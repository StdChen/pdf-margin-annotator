import { App, TFile } from 'obsidian';
import { AnnoFile, PDFAnnotation } from './types';

/**
 * 批注仓库：以 sidecar JSON（<pdf>.annot.json）持久化，
 * 内存缓存 + 防抖写盘，并向所有订阅者广播变更。
 */
export class AnnotationHub {
	private cache = new Map<string, PDFAnnotation[]>();
	private timers = new Map<string, number>();
	private listeners = new Set<(path: string) => void>();
	private app: App;

	constructor(app: App) {
		this.app = app;
		this.app.vault.on('rename', (file, oldPath) => {
			if (file instanceof TFile && file.extension === 'pdf') {
				void this.renameSidecar(oldPath, file.path);
			}
		});
		this.app.vault.on('delete', (file) => {
			if (file instanceof TFile && file.extension === 'pdf') this.cache.delete(file.path);
		});
	}

	sidecar(pdfPath: string): string {
		return `${pdfPath}.annot.json`;
	}

	onChange(cb: (path: string) => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	private emit(path: string) {
		for (const cb of this.listeners) cb(path);
	}

	async ensure(path: string): Promise<PDFAnnotation[]> {
		const cached = this.cache.get(path);
		if (cached) return cached;
		const items = await this.readSidecar(path);
		this.cache.set(path, items);
		return items;
	}

	private async readSidecar(path: string): Promise<PDFAnnotation[]> {
		const sp = this.sidecar(path);
		try {
			if (!(await this.app.vault.adapter.exists(sp))) return [];
			const raw = await this.app.vault.adapter.read(sp);
			const parsed = JSON.parse(raw) as AnnoFile;
			const list = Array.isArray(parsed?.annotations) ? parsed.annotations : [];
			return list.filter((a) => a && a.id && a.page > 0).map((a) => ({ ...a, rects: a.rects ?? [] }));
		} catch (e) {
			console.error('[PDF Annotator] 读取批注失败', path, e);
			return [];
		}
	}

	get(path: string): PDFAnnotation[] {
		return this.cache.get(path) ?? [];
	}

	add(path: string, anno: PDFAnnotation) {
		const list = this.cache.get(path) ?? [];
		list.push(anno);
		this.cache.set(path, list);
		this.touch(path);
	}

	update(path: string, anno: PDFAnnotation) {
		const list = this.cache.get(path) ?? [];
		const i = list.findIndex((a) => a.id === anno.id);
		if (i >= 0) list[i] = anno;
		else list.push(anno);
		this.cache.set(path, list);
		this.touch(path);
	}

	remove(path: string, id: string) {
		const list = this.cache.get(path) ?? [];
		const i = list.findIndex((a) => a.id === id);
		if (i >= 0) list.splice(i, 1);
		this.cache.set(path, list);
		this.touch(path, true);
	}

	clear(path: string) {
		this.cache.set(path, []);
		this.touch(path, true);
	}

	/** 整体替换（撤销用） */
	replace(path: string, list: PDFAnnotation[]) {
		this.cache.set(path, list.map((a) => ({ ...a, rects: a.rects ?? [] })));
		this.touch(path, true);
	}

	/** 页面重排后重映射页码 */
	remapPages(path: string, map: Map<number, number>) {
		const list = this.cache.get(path) ?? [];
		const next: PDFAnnotation[] = [];
		for (const a of list) {
			const np = map.get(a.page);
			if (np) next.push({ ...a, page: np });
		}
		this.cache.set(path, next);
		this.touch(path, true);
	}

	private touch(path: string, immediate = false) {
		const old = this.timers.get(path);
		if (old) window.clearTimeout(old);
		if (immediate) {
			void this.flush(path);
		} else {
			const t = window.setTimeout(() => {
				this.timers.delete(path);
				void this.flush(path);
			}, 450);
			this.timers.set(path, t);
		}
		this.emit(path);
	}

	async flush(path: string): Promise<void> {
		const items = this.cache.get(path);
		if (!items) return;
		const sp = this.sidecar(path);
		const payload: AnnoFile = {
			version: 1,
			source: path,
			updatedAt: Date.now(),
			annotations: items,
		};
		try {
			await this.app.vault.adapter.write(sp, JSON.stringify(payload, null, '\t'));
		} catch (e) {
			console.error('[PDF Annotator] 保存批注失败', sp, e);
		}
	}

	private async renameSidecar(oldPath: string, newPath: string) {
		const from = this.sidecar(oldPath);
		const to = this.sidecar(newPath);
		try {
			if (!(await this.app.vault.adapter.exists(from))) return;
			await this.app.vault.adapter.rename(from, to);
			const cached = this.cache.get(oldPath);
			if (cached) {
				this.cache.delete(oldPath);
				this.cache.set(newPath, cached);
			}
			this.emit(newPath);
		} catch (e) {
			console.error('[PDF Annotator] 批注文件随 PDF 重命名失败', e);
		}
	}
}
