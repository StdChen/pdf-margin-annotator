import { FileView, Menu, Notice, Scope, TFile, WorkspaceLeaf, normalizePath, setIcon } from 'obsidian';
import { PDFEngine, EngineHost } from './engine';
import { DisplayMode, PDFAnnotation } from './types';
import { readPageInfo, writePdf } from './pdfwrite';
import { PageManagerModal, PlanEntry, SaveEditModal, SignatureModal, buildMarkdown } from './modals';
import type PdfAnnotatorPlugin from './main';

export const VIEW_TYPE_PDF_ANNOTATOR = 'pdf-annotator-view';

export class PDFAnnotatorView extends FileView {
	plugin: PdfAnnotatorPlugin;
	file: TFile | null = null;
	engine: PDFEngine | null = null;

	private rootEl: HTMLElement;
	private editBarEl: HTMLElement;
	private initialPage = 1;
	/** 撤销快照去抖：输入类更新（便签自动保存）会高频触发，合并成一步 */
	private lastSnapKey = '';
	private lastSnapAt = 0;

	constructor(leaf: WorkspaceLeaf, plugin: PdfAnnotatorPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType() {
		return VIEW_TYPE_PDF_ANNOTATOR;
	}

	getDisplayText() {
		const f = (this as any).file as TFile | null;
		return f ? f.basename : 'PDF';
	}

	getIcon() {
		return 'file-text';
	}

	async onOpen() {
		this.plugin.log('view.onOpen');
		this.contentEl.addClass('pa-content');
		this.editBarEl = this.contentEl.createDiv({ cls: 'pa-editbar' });
		this.editBarEl.style.display = 'none';
		this.buildEditBar();
		this.rootEl = this.contentEl.createDiv({ cls: 'pa-host' });

		this.scope = new Scope(this.app.scope);
		const bind = (key: string, fn: () => void) => {
			this.scope.register([], key, (e) => {
				fn();
				e.preventDefault?.();
				return false;
			});
		};
		bind('1', () => this.engine?.setTool('highlight'));
		bind('2', () => this.engine?.setTool('underline'));
		bind('3', () => this.engine?.setTool('strikeout'));
		bind('4', () => this.engine?.setTool('squiggly'));
		bind('5', () => this.engine?.setTool('box'));
		bind('6', () => this.engine?.setTool('pen'));
		bind('7', () => this.engine?.setTool('note'));
		bind('8', () => this.engine?.setTool('stamp'));
		bind('9', () => this.engine?.setTool('textselect'));
		bind('0', () => this.engine?.setTool('translate'));
		bind('v', () => this.engine?.setTool('select'));
		bind('e', () => this.engine?.setTool('eraser'));
		this.scope.register(['Mod'], '=', () => {
			if (this.engine) this.engine.setZoom(this.engine.getZoom() + 0.1);
			return false;
		});
		this.scope.register(['Mod'], '-', () => {
			if (this.engine) this.engine.setZoom(this.engine.getZoom() - 0.1);
			return false;
		});
	}

	async onClose() {
		this.engine?.destroy();
		this.engine = null;
	}

	async onLoadFile(file: TFile): Promise<void> {
		if (file.extension.toLowerCase() !== 'pdf') {
			new Notice('该视图只支持 PDF 文件');
			return;
		}
		this.file = file;
		this.plugin.log(`view.onLoadFile ${file.path}`);
		await this.plugin.hub.ensure(file.path);
		this.plugin.rememberPdfView(this);
		await this.mountEngine();
		(this.leaf as any).updateHeader?.();
	}

	async onUnloadFile(file: TFile): Promise<void> {
		this.engine?.destroy();
		this.engine = null;
		this.file = null;
		this.rootEl?.empty();
	}

	getState(): any {
		return { ...super.getState(), page: this.engine?.getCurrentPage() ?? 1 };
	}

	async setState(state: any, result: any): Promise<void> {
		this.initialPage = state?.page ?? 1;
		await super.setState(state, result);
	}

	/* ---------------- 挂载 ---------------- */

	async mountEngine() {
		if (!this.file) return;
		this.engine?.destroy();
		this.rootEl.empty();
		const root = this.rootEl.createDiv({ cls: 'pa-root-host' });
		const engine = new PDFEngine(root, this.makeHost());
		this.engine = engine;
		try {
			await engine.load();
			this.plugin.log(`engine loaded pages=${engine.getPageCount()}`);
		} catch (e: any) {
			this.plugin.log('engine.load threw: ' + (e?.stack ?? e));
			new Notice('PDF 渲染失败，已记录到插件目录 debug.log', 6000);
		}
		if (this.plugin.settings.editOnOpen && !engine.editMode) this.enterEditMode();
	}

	openInAnnotator(file: TFile) {
		void this.app.workspace.getLeaf('tab').setViewState({
			type: VIEW_TYPE_PDF_ANNOTATOR,
			state: { file: file.path },
			active: true,
		});
	}

	/** 切回 Obsidian 原生 PDF 视图（渲染失败时的退路） */
	openNativeView() {
		if (!this.file) return;
		void this.leaf.setViewState({ type: 'pdf', state: { file: this.file.path } });
	}

	/** 记录一次撤销点（同一批注的连续输入合并为一步） */
	snapshot(key: string) {
		const now = Date.now();
		if (key === this.lastSnapKey && now - this.lastSnapAt < 900) {
			this.lastSnapAt = now;
			return;
		}
		this.lastSnapKey = key;
		this.lastSnapAt = now;
		this.engine?.pushUndo();
	}

	private makeHost(): EngineHost {
		const view = this;
		const path = () => view.file?.path ?? '';
		return {
			getPdfData: async () => {
				if (!view.file) return new ArrayBuffer(0);
				return await view.app.vault.readBinary(view.file);
			},
			getAnnotations: () => {
				const p = path();
				return p ? view.plugin.hub.get(p) : [];
			},
			addAnnotation: (a: PDFAnnotation) => {
				const p = path();
				if (!p) return;
				view.snapshot(`add:${a.id}`);
				view.plugin.hub.add(p, a);
				view.plugin.refreshSidebar(p);
			},
			updateAnnotation: (a: PDFAnnotation) => {
				const p = path();
				if (!p) return;
				view.snapshot(`upd:${a.id}`);
				view.plugin.hub.update(p, a);
				view.plugin.refreshSidebar(p);
			},
			removeAnnotation: (id: string) => {
				const p = path();
				if (!p) return;
				view.snapshot(`del:${id}`);
				view.plugin.hub.remove(p, id);
				view.plugin.refreshSidebar(p);
			},
			replaceAnnotations: (list: PDFAnnotation[]) => {
				const p = path();
				if (!p) return;
				view.plugin.hub.replace(p, list);
			},
			refreshSidebar: () => {
				const p = path();
				if (p) view.plugin.refreshSidebar(p);
			},
			copyText: async (text: string, label?: string) => {
				try {
					await navigator.clipboard.writeText(text);
					new Notice(label ?? '已复制到剪贴板');
				} catch (e) {
					new Notice('复制失败：' + String(e));
				}
			},
			insertIntoNote: (md: string) => view.insertIntoNote(md),
			toast: (msg: string) => new Notice(msg, 2400),
			exportNotes: () => view.exportNotes(),
			openSidebar: () => view.plugin.activateSidebar(),
			getDisplayMode: () => view.plugin.settings.displayMode,
			setDisplayMode: (m: DisplayMode) => {
				view.plugin.settings.displayMode = m;
				void view.plugin.saveSettings();
			},
			readAsset: (rel: string) => view.plugin.readAsset(rel),
			onEditModeChange: (on: boolean) => {
				view.editBarEl.style.display = on ? 'flex' : 'none';
			},
			getInitialPage: () => view.initialPage,
			openExternal: () => {
				if (view.file) (view.app as any).openWithDefaultApp?.(view.file.path);
			},
			log: (msg: string) => view.plugin.log(msg),
			openNativeView: () => view.openNativeView(),
			enterEdit: () => view.enterEditMode(),
			translate: (text: string) => view.plugin.translate(text),
			getTranslateTarget: () => view.plugin.settings.translateTarget || 'zh-CN',
			getToolbarPos: () => ({
				side: view.plugin.settings.toolbarSide ?? 'left',
				top: view.plugin.settings.toolbarTop ?? 96,
				left: view.plugin.settings.toolbarLeft ?? 120,
			}),
			saveToolbarPos: (pos) => {
				view.plugin.settings.toolbarSide = pos.side;
				view.plugin.settings.toolbarTop = pos.top;
				view.plugin.settings.toolbarLeft = pos.left;
				void view.plugin.saveSettings();
			},
			getAuthor: () => view.plugin.settings.authorName ?? '',
			getToolOrder: () => view.plugin.settings.toolOrder ?? [],
			saveToolOrder: (order: string[]) => {
				view.plugin.settings.toolOrder = order;
				void view.plugin.saveSettings();
			},
			getStrokeWidth: () => view.plugin.settings.strokeWidth ?? null,
			saveStrokeWidth: (w: number) => {
				view.plugin.settings.strokeWidth = w;
				void view.plugin.saveSettings();
			},
			getCardWidth: () => view.plugin.settings.cardWidth ?? null,
			saveCardWidth: (w: number) => {
				view.plugin.settings.cardWidth = w;
				void view.plugin.saveSettings();
			},
		};
	}

	/* ---------------- 编辑栏 ---------------- */

	private buildEditBar() {
		const bar = this.editBarEl;
		const label = bar.createDiv({ cls: 'pa-eb-label' });
		setIcon(label, 'square-pen');
		label.createSpan({ text: '编辑 PDF' });

		const group = (names: string[]) => {
			const g = bar.createDiv({ cls: 'pa-eb-group' });
			void names;
			return g;
		};
		const g1 = group(['content']);
		const mk = (parent: HTMLElement, icon: string, text: string, fn: () => void, etool?: string) => {
			const b = parent.createDiv({ cls: 'pa-eb-btn' });
			if (etool) b.dataset.etool = etool;
			setIcon(b.createSpan({ cls: 'pa-eb-ico' }), icon);
			b.createSpan({ cls: 'pa-eb-txt', text });
			b.addEventListener('click', fn);
			return b;
		};

		mk(g1, 'type', '文本', () => {
			this.engine?.setEditTool('text');
			new Notice('在页面上点击以放置文本框');
		}, 'text');
		mk(g1, 'text-cursor-input', '改字', () => {
			this.engine?.setEditTool('retouch');
			new Notice('点击要修改的文字：会取样字号与底色，输入新文字后覆盖写入', 5000);
		}, 'retouch');
		mk(g1, 'image', '图片', () => this.pickImage(), 'image');
		const shapeBtn = mk(g1, 'shapes', '形状', () => this.showShapeMenu(shapeBtn), 'shape');
		mk(g1, 'square', '涂白', () => {
			this.engine?.setEditTool('whiteout');
			new Notice('拖拽画出白色遮挡区，之后可在上面加文字');
		}, 'whiteout');
		mk(g1, 'signature', '签名', () => this.openSignature(), 'ink');

		bar.createDiv({ cls: 'pa-eb-sep' });
		const g2 = group(['page']);
		mk(g2, 'layout-list', '页面', () => this.openPageManager());

		bar.createDiv({ cls: 'pa-eb-sep' });
		const g3 = group(['ops']);
		mk(g3, 'undo-2', '撤销', () => this.engine?.undo());
		mk(g3, 'trash-2', '清空', () => {
			this.engine?.clearEditObjects();
			new Notice('已清空待写入的对象');
		});

		bar.createDiv({ cls: 'pa-eb-spacer' });

		const saveBtn = bar.createEl('button', { cls: 'pa-eb-save', text: '保存' });
		saveBtn.addEventListener('click', () => this.openSave());

		const exit = bar.createEl('button', { cls: 'pa-eb-exit', text: '退出编辑' });
		exit.addEventListener('click', () => this.exitEditMode());
	}

	private showShapeMenu(anchor: HTMLElement) {
		const menu = new Menu();
		const items: { label: string; tool: 'rect' | 'ellipse' | 'line' | 'arrow' }[] = [
			{ label: '矩形', tool: 'rect' },
			{ label: '椭圆', tool: 'ellipse' },
			{ label: '直线', tool: 'line' },
			{ label: '箭头', tool: 'arrow' },
		];
		for (const it of items) {
			menu.addItem((i) =>
				i.setTitle(it.label).onClick(() => {
					this.engine?.setEditTool(it.tool);
					new Notice(`拖拽绘制${it.label}`);
				})
			);
		}
		const r = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: r.left, y: r.bottom + 4 });
	}

	private pickImage() {
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = 'image/png,image/jpeg';
		input.addEventListener('change', async () => {
			const f = input.files?.[0];
			if (!f) return;
			const reader = new FileReader();
			reader.onload = () => {
				const url = String(reader.result ?? '');
				if (url) this.engine?.setPendingImage(url);
			};
			reader.readAsDataURL(f);
		});
		input.click();
	}

	private openSignature() {
		new SignatureModal(this.app, (dataUrl) => {
			if (dataUrl) this.engine?.setPendingImage(dataUrl);
		}).open();
	}

	enterEditMode() {
		if (!this.engine) return;
		this.closeAnnoPopup();
		this.engine.setEditMode(true);
		this.editBarEl.style.display = 'flex';
	}

	exitEditMode() {
		if (!this.engine) return;
		if (this.engine.hasEditObjects()) {
			new Notice('退出编辑会丢弃未保存的编辑内容；如需保留请先「保存」', 4000);
		}
		this.engine.setEditMode(false);
		this.editBarEl.style.display = 'none';
	}

	private closeAnnoPopup() {
		/* 弹窗由 engine 自行管理，切换模式时会自动关闭 */
	}

	/* ---------------- 保存 ---------------- */

	private openSave() {
		if (!this.file || !this.engine) return;
		const name = `${this.file.basename} (已编辑)`;
		new SaveEditModal(this.app, name, this.plugin.settings.flattenOnSave, (res) => void this.doSave(res.filename, res.mode, res.flatten)).open();
	}

	private async doSave(filenameInput: string, mode: 'copy' | 'overwrite', flatten: boolean) {
		const file = this.file;
		const engine = this.engine;
		if (!file || !engine) return;
		if (!engine.hasEditObjects() && !flatten) {
			new Notice('没有需要写入的内容');
			return;
		}
		const notice = new Notice('正在写入 PDF…', 0);
		const warnings: string[] = [];
		try {
			const bytes = await engine.getOriginalBytes();
			const fontBytes = await this.plugin.getFontBytes();
			const out = await writePdf({
				bytes,
				objects: engine.getEditObjects(),
				annotations: this.plugin.hub.get(file.path),
				flatten,
				conv: engine.convertPoint,
				fontBytes,
				warnings,
			});
			if (warnings.length) {
				console.warn('[PDF Annotator] 写入告警', warnings);
				new Notice('⚠ ' + warnings[0] + (warnings.length > 1 ? `（共 ${warnings.length} 处同类问题）` : ''), 12000);
			}
			const folder = file.parent?.path && file.parent.path !== '/' ? file.parent.path : '';

			if (mode === 'copy') {
				const clean = filenameInput.replace(/\.pdf$/i, '').trim() || `${file.basename} (已编辑)`;
				let target = normalizePath(folder ? `${folder}/${clean}.pdf` : `${clean}.pdf`);
				let i = 2;
				while (await this.app.vault.adapter.exists(target)) {
					target = normalizePath(folder ? `${folder}/${clean} ${i}.pdf` : `${clean} ${i}.pdf`);
					i++;
				}
				const created = await this.app.vault.createBinary(target, out.slice().buffer as ArrayBuffer);
				await this.copySidecar(file.path, created.path, null);
				new Notice(`已生成 ${created.basename}.pdf`);
				await this.app.workspace.getLeaf('tab').openFile(created);
			} else {
				const bakPath = normalizePath(folder ? `${folder}/${file.basename}.bak.pdf` : `${file.basename}.bak.pdf`);
				const src = await this.app.vault.readBinary(file);
				if (await this.app.vault.adapter.exists(bakPath)) {
					await this.app.vault.adapter.writeBinary(bakPath, src);
				} else {
					await this.app.vault.createBinary(bakPath, src);
				}
				await this.app.vault.modifyBinary(file, out.slice().buffer as ArrayBuffer);
				new Notice('已覆盖保存，原文件备份为 .bak.pdf');
				engine.setEditMode(false);
				this.editBarEl.style.display = 'none';
				await this.mountEngine();
			}
		} catch (e: any) {
			console.error('[PDF Annotator] 写入失败', e);
			new Notice('写入失败：' + (e?.message ?? String(e)), 6000);
		} finally {
			notice.hide();
		}
	}

	/* ---------------- 页面管理 ---------------- */

	private async openPageManager() {
		const file = this.file;
		const engine = this.engine;
		if (!file || !engine) return;
		const bytes = await engine.getOriginalBytes();
		const pages = await readPageInfo(bytes);
		new PageManagerModal(
			this.app,
			file,
			pages,
			(i) => engine.pageThumb(i),
			(plan) => void this.exportPlan(file, plan)
		).open();
	}

	private async exportPlan(file: TFile, plan: PlanEntry[]) {
		const engine = this.engine;
		if (!engine) return;
		const notice = new Notice('正在生成新 PDF…', 0);
		try {
			const bytes = await engine.getOriginalBytes();
			const planOut = plan.map((e) =>
				e.kind === 'src'
					? { kind: 'src' as const, src: e.src, rotate: e.rotate }
					: { kind: 'blank' as const, width: e.width, height: e.height, rotate: e.rotate }
			);
			const out = await writePdf({
				bytes,
				plan: planOut,
				conv: engine.convertPoint,
				annotations: this.plugin.hub.get(file.path),
				flatten: false,
			});
			const folder = file.parent?.path && file.parent.path !== '/' ? file.parent.path : '';
			let target = normalizePath(folder ? `${folder}/${file.basename} 重组.pdf` : `${file.basename} 重组.pdf`);
			let i = 2;
			while (await this.app.vault.adapter.exists(target)) {
				target = normalizePath(folder ? `${folder}/${file.basename} 重组 ${i}.pdf` : `${file.basename} 重组 ${i}.pdf`);
				i++;
			}
			const created = await this.app.vault.createBinary(target, out.slice().buffer as ArrayBuffer);

			// 重映射批注页码
			const map = new Map<number, number>();
			plan.forEach((e, idx) => {
				if (e.kind === 'src' && !map.has(e.src + 1)) map.set(e.src + 1, idx + 1);
			});
			await this.copySidecar(file.path, created.path, map);

			new Notice(`已生成 ${created.basename}.pdf`);
			await this.app.workspace.getLeaf('tab').openFile(created);
		} catch (e: any) {
			console.error('[PDF Annotator] 页面导出失败', e);
			new Notice('导出失败：' + (e?.message ?? String(e)), 6000);
		} finally {
			notice.hide();
		}
	}

	private async copySidecar(srcPath: string, dstPath: string, map: Map<number, number> | null) {
		const list = this.plugin.hub.get(srcPath);
		if (!list.length) return;
		const remapped = map
			? list
					.filter((a) => map.has(a.page))
					.map((a) => ({ ...a, page: map.get(a.page)! }))
			: list.map((a) => ({ ...a }));
		const payload = { version: 1, source: dstPath, updatedAt: Date.now(), annotations: remapped };
		await this.app.vault.adapter.write(`${dstPath}.annot.json`, JSON.stringify(payload, null, '\t'));
	}

	/* ---------------- 导出与插入 ---------------- */

	async exportNotes() {
		const file = this.file;
		if (!file) return;
		const list = this.plugin.hub.get(file.path);
		if (!list.length) {
			new Notice('当前 PDF 还没有批注');
			return;
		}
		const md = buildMarkdown(file, list);
		const folder = file.parent?.path && file.parent.path !== '/' ? file.parent.path : '';
		const target = normalizePath(folder ? `${folder}/${file.basename} 批注.md` : `${file.basename} 批注.md`);
		try {
			if (await this.app.vault.adapter.exists(target)) {
				const f = this.app.vault.getAbstractFileByPath(target);
				if (f instanceof TFile) await this.app.vault.modify(f, md);
			} else {
				await this.app.vault.create(target, md);
			}
			const f = this.app.vault.getAbstractFileByPath(target);
			if (f instanceof TFile) await this.app.workspace.getLeaf('tab').openFile(f);
			new Notice('批注笔记已导出');
		} catch (e: any) {
			new Notice('导出失败：' + (e?.message ?? String(e)));
		}
	}

	async insertIntoNote(md: string) {
		const view = this.plugin.lastMarkdownView;
		if (view && view.editor) {
			view.editor.replaceSelection(`${md}\n\n`);
			new Notice('已写入当前笔记');
			return;
		}
		try {
			await navigator.clipboard.writeText(md);
			new Notice('没有打开的 Markdown 笔记，已复制到剪贴板');
		} catch (e) {
			new Notice('写入失败：' + String(e));
		}
	}
}
