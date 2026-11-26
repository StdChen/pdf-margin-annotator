import { App, ButtonComponent, Modal, Notice, Setting, TFile } from 'obsidian';
import { PDFAnnotation } from './types';
import { writePdf } from './pdfwrite';

/* ------------------------------------------------------------------ *
 * 保存编辑
 * ------------------------------------------------------------------ */

export interface SaveResult {
	mode: 'copy' | 'overwrite';
	flatten: boolean;
	filename: string;
}

export class SaveEditModal extends Modal {
	private result: SaveResult;
	private onSubmit: (r: SaveResult) => void;

	constructor(app: App, defaultName: string, flattenDefault: boolean, onSubmit: (r: SaveResult) => void) {
		super(app);
		this.onSubmit = onSubmit;
		this.result = { mode: 'copy', flatten: flattenDefault, filename: defaultName };
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.addClass('pa-modal');
		contentEl.createEl('h3', { text: '保存 PDF 编辑' });

		new Setting(contentEl)
			.setName('另存为新文件')
			.setDesc('保留原文件不变，生成一份带编辑内容的新 PDF')
			.addText((t) =>
				t.setValue(this.result.filename).onChange((v) => {
					this.result.filename = v.trim() || this.result.filename;
				})
			)
			.addButton((b) =>
				b
					.setButtonText('另存为')
					.setCta()
					.onClick(() => {
						this.result.mode = 'copy';
						this.finish();
					})
			);

		new Setting(contentEl)
			.setName('覆盖原文件')
			.setDesc('会先在同一目录备份一份 .bak 文件，再写入原文件')
			.addButton((b) =>
				b
					.setButtonText('覆盖保存')
					.setWarning()
					.onClick(() => {
						this.result.mode = 'overwrite';
						this.finish();
					})
			);

		new Setting(contentEl)
			.setName('同时把批注写入 PDF')
			.setDesc('高亮、下划线、便签正文会一并扁平化进新 PDF，便于分享')
			.addToggle((t) =>
				t.setValue(this.result.flatten).onChange((v) => {
					this.result.flatten = v;
				})
			);

		const hint = contentEl.createDiv({ cls: 'pa-modal-hint' });
		hint.setText(
			'说明：文本框为可选中/可搜索的真实文本（嵌入系统中文字体子集）；涂白+文字可覆盖原内容，但无法修改原 PDF 已有的排版文字——这是 PDF 格式本身的限制。'
		);
	}

	private finish() {
		this.close();
		this.onSubmit(this.result);
	}

	onClose() {
		this.contentEl.empty();
	}
}

/* ------------------------------------------------------------------ *
 * 页面管理
 * ------------------------------------------------------------------ */

export interface PlanEntry {
	kind: 'src' | 'blank';
	src: number;
	rotate: number;
	width: number;
	height: number;
}

export class PageManagerModal extends Modal {
	private plan: PlanEntry[] = [];
	private listEl: HTMLElement;
	private file: TFile;
	private thumbs: (i: number) => string | undefined;
	private onSubmit: (plan: PlanEntry[]) => void;

	constructor(
		app: App,
		file: TFile,
		pages: { width: number; height: number }[],
		thumbs: (i: number) => string | undefined,
		onSubmit: (plan: PlanEntry[]) => void
	) {
		super(app);
		this.file = file;
		this.thumbs = thumbs;
		this.onSubmit = onSubmit;
		this.plan = pages.map((p, i) => ({ kind: 'src', src: i, rotate: 0, width: p.width, height: p.height }));
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.addClass('pa-modal pa-pagemgr');
		contentEl.createEl('h3', { text: `页面管理 · ${this.file.basename}` });
		contentEl.createDiv({
			cls: 'pa-modal-hint',
			text: '调整顺序 / 旋转 / 删除 / 复制 / 插入空白页，确认后导出为新的 PDF 文件（原文件不变）。',
		});
		this.listEl = contentEl.createDiv({ cls: 'pa-page-list' });
		this.renderList();
		const foot = contentEl.createDiv({ cls: 'pa-modal-foot' });
		const exportBtn = foot.createEl('button', { cls: 'pa-btn pa-btn-primary', text: '导出为新 PDF' });
		exportBtn.addEventListener('click', () => {
			this.close();
			this.onSubmit(this.plan);
		});
		const cancel = foot.createEl('button', { cls: 'pa-btn', text: '取消' });
		cancel.addEventListener('click', () => this.close());
	}

	private renderList() {
		this.listEl.empty();
		this.plan.forEach((e, i) => {
			const item = this.listEl.createDiv({ cls: 'pa-page-item' });
			item.dataset.index = String(i);
			const thumbSrc = e.kind === 'src' ? this.thumbs(e.src) : undefined;
			if (thumbSrc) {
				const im = item.createEl('img', { cls: 'pa-page-thumb' });
				im.src = thumbSrc;
			} else {
				item.createDiv({ cls: 'pa-page-thumb pa-page-thumb-blank' });
			}
			const num = item.createDiv({ cls: 'pa-page-num', text: e.kind === 'src' ? `原 p.${e.src + 1}` : '空白页' });
			if (e.rotate) num.createSpan({ cls: 'pa-page-rot', text: `${e.rotate}°` });
			const ops = item.createDiv({ cls: 'pa-page-ops' });
			const mk = (label: string, fn: () => void, disabled = false) => {
				const b = ops.createEl('button', { cls: 'pa-mini-btn', text: label });
				if (disabled) b.setAttribute('disabled', 'true');
				b.addEventListener('click', fn);
			};
			mk('↑', () => {
				if (i === 0) return;
				[this.plan[i - 1], this.plan[i]] = [this.plan[i], this.plan[i - 1]];
				this.renderList();
			});
			mk('↓', () => {
				if (i === this.plan.length - 1) return;
				[this.plan[i + 1], this.plan[i]] = [this.plan[i], this.plan[i + 1]];
				this.renderList();
			});
			mk('↻', () => {
				e.rotate = (e.rotate + 90) % 360;
				this.renderList();
			});
			mk('复制', () => {
				this.plan.splice(i + 1, 0, { ...e });
				this.renderList();
			});
			mk('＋空白', () => {
				this.plan.splice(i + 1, 0, { kind: 'blank', src: -1, rotate: 0, width: 595, height: 842 });
				this.renderList();
			});
			mk('删除', () => {
				if (this.plan.length <= 1) return;
				this.plan.splice(i, 1);
				this.renderList();
			});
		});
	}

	onClose() {
		this.contentEl.empty();
	}
}

/* ------------------------------------------------------------------ *
 * 手写签名
 * ------------------------------------------------------------------ */

export class SignatureModal extends Modal {
	private canvas: HTMLCanvasElement;
	private onSubmit: (dataUrl: string | null) => void;
	private points: number[][] = [];
	private drawing = false;

	constructor(app: App, onSubmit: (dataUrl: string | null) => void) {
		super(app);
		this.onSubmit = onSubmit;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.addClass('pa-modal');
		contentEl.createEl('h3', { text: '手写签名' });
		contentEl.createDiv({ cls: 'pa-modal-hint', text: '在下方方框内按住鼠标书写，确认后插入到 PDF 页面。' });
		this.canvas = contentEl.createEl('canvas', { cls: 'pa-sign-canvas' });
		this.canvas.width = 640;
		this.canvas.height = 220;
		const ctx = this.canvas.getContext('2d')!;
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
		ctx.strokeStyle = '#0b3d91';
		ctx.lineWidth = 2.6;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		const pos = (ev: PointerEvent) => {
			const r = this.canvas.getBoundingClientRect();
			return { x: ((ev.clientX - r.left) / r.width) * this.canvas.width, y: ((ev.clientY - r.top) / r.height) * this.canvas.height };
		};
		this.canvas.addEventListener('pointerdown', (ev) => {
			this.drawing = true;
			this.points = [];
			const p = pos(ev);
			this.points.push([p.x, p.y]);
			ctx.beginPath();
			ctx.moveTo(p.x, p.y);
		});
		this.canvas.addEventListener('pointermove', (ev) => {
			if (!this.drawing) return;
			const p = pos(ev);
			this.points.push([p.x, p.y]);
			ctx.lineTo(p.x, p.y);
			ctx.stroke();
		});
		window.addEventListener('pointerup', () => (this.drawing = false));

		const foot = contentEl.createDiv({ cls: 'pa-modal-foot' });
		const ok = foot.createEl('button', { cls: 'pa-btn pa-btn-primary', text: '插入签名' });
		ok.addEventListener('click', () => {
			if (this.points.length < 3) {
				new Notice('请先书写签名');
				return;
			}
			// 裁掉空白，输出透明 PNG
			const box = this.points.reduce(
				(acc, p) => ({ x0: Math.min(acc.x0, p[0]), y0: Math.min(acc.y0, p[1]), x1: Math.max(acc.x1, p[0]), y1: Math.max(acc.y1, p[1]) }),
				{ x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9 }
			);
			const pad = 8;
			const w = box.x1 - box.x0 + pad * 2;
			const h = box.y1 - box.y0 + pad * 2;
			const out = document.createElement('canvas');
			out.width = Math.round(w);
			out.height = Math.round(h);
			const octx = out.getContext('2d')!;
			octx.drawImage(this.canvas, box.x0 - pad, box.y0 - pad, w, h, 0, 0, out.width, out.height);
			this.close();
			this.onSubmit(out.toDataURL('image/png'));
		});
		const clear = foot.createEl('button', { cls: 'pa-btn', text: '清空' });
		clear.addEventListener('click', () => {
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
			this.points = [];
		});
		const cancel = foot.createEl('button', { cls: 'pa-btn', text: '取消' });
		cancel.addEventListener('click', () => {
			this.close();
			this.onSubmit(null);
		});
	}

	onClose() {
		this.contentEl.empty();
	}
}

/* ------------------------------------------------------------------ *
 * 导出批注为 Markdown
 * ------------------------------------------------------------------ */

export function buildMarkdown(file: TFile, annotations: PDFAnnotation[]): string {
	const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
	const lines: string[] = [
		'---',
		`source: "[[${file.path}]]"`,
		`pages: ${Math.max(...annotations.map((a) => a.page), 0)}`,
		`annotations: ${annotations.length}`,
		`exported: ${now}`,
		'---',
		'',
		`# ${file.basename} · 批注`,
		'',
		`> 共 ${annotations.length} 条批注，导出时间 ${now}`,
		'',
	];
	const byPage = new Map<number, PDFAnnotation[]>();
	for (const a of annotations) {
		const arr = byPage.get(a.page) ?? [];
		arr.push(a);
		byPage.set(a.page, arr);
	}
	for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
		lines.push(`## 第 ${page} 页`, '');
		for (const a of byPage.get(page)!) {
			const type = TYPE_CN[a.type] ?? a.type;
			lines.push(`- **${type}** · [[${file.path}#page=${page}]]`);
			if (a.text) {
				for (const l of a.text.split(/\n+/)) lines.push(`  > ${l}`);
			}
			if (a.note) {
				lines.push('');
				for (const l of a.note.split(/\n+/)) lines.push(`  ${l}`);
			}
			lines.push('');
		}
	}
	return lines.join('\n');
}

const TYPE_CN: Record<string, string> = {
	highlight: '高亮',
	underline: '下划线',
	strikeout: '删除线',
	squiggly: '波浪线',
	box: '区域',
	pen: '手绘',
	note: '便签',
	stamp: '图章',
};
