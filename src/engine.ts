import { setIcon } from 'obsidian';
import * as pdfjsLib from 'pdfjs-dist';
import workerSource from 'virtual:pdfworker';
import {
	AnnoType,
	DisplayMode,
	EditObj,
	EditObjType,
	NormRect,
	PDFAnnotation,
	PALETTE,
	STAMPS,
	ToolId,
	clamp,
	mergeLineRects,
	paletteOf,
	uid,
	TOOLS,
	WIDTH_STEPS,
	WIDTH_TOOLS,
} from './types';
import { PointConv, PointInfo } from './pdfwrite';

/* ------------------------------------------------------------------ *
 * pdf.js 运行环境
 * ------------------------------------------------------------------ */

let workerBooted = false;

function bootWorker() {
	if (workerBooted) return;
	workerBooted = true;
	try {
		const blob = new Blob([workerSource as unknown as string], { type: 'application/javascript' });
		const url = URL.createObjectURL(blob);
		(pdfjsLib as any).GlobalWorkerOptions.workerPort = new Worker(url);
	} catch (e) {
		console.error('[PDF Annotator] worker 启动失败，回退主线程渲染', e);
	}
}

/** 从本地插件目录读取 cmaps / standard_fonts（中文 PDF 取词必需） */
function makeCMapFactory(read: (rel: string) => Promise<Uint8Array | null>) {
	return class {
		async fetch({ name }: { name: string }) {
			const data = await read(`${name}.bcmap`);
			if (!data) throw new Error(`cmap not found: ${name}`);
			return { cMapData: data, compressionType: 1 };
		}
	};
}

function makeFontFactory(read: (rel: string) => Promise<Uint8Array | null>) {
	return class {
		async fetch({ filename }: { filename: string }) {
			const data = await read(filename);
			if (!data) throw new Error(`font not found: ${filename}`);
			return data;
		}
	};
}

/* ------------------------------------------------------------------ *
 * 宿主接口（由 Obsidian 侧实现）
 * ------------------------------------------------------------------ */

export interface EngineHost {
	getPdfData(): Promise<ArrayBuffer>;
	getAnnotations(): PDFAnnotation[];
	addAnnotation(a: PDFAnnotation): void;
	updateAnnotation(a: PDFAnnotation): void;
	removeAnnotation(id: string): void;
	copyText(text: string, label?: string): void;
	insertIntoNote?(markdown: string): void;
	toast(msg: string): void;
	exportNotes(): void;
	openSidebar(): void;
	getDisplayMode(): DisplayMode;
	setDisplayMode(m: DisplayMode): void;
	readAsset(rel: string): Promise<Uint8Array | null>;
	/** 进入/退出编辑模式时通知宿主（宿主负责顶部编辑栏） */
	onEditModeChange?(on: boolean): void;
	onPageChange?(page: number): void;
	getInitialPage?(): number;
	openExternal?(): void;
	log?(msg: string): void;
	openNativeView?(): void;
	/** 进入 PDF 编辑模式（由宿主切换顶部编辑栏） */
	enterEdit?(): void;
	/** 翻译文本；失败返回 null */
	translate?(text: string): Promise<string | null>;
	getTranslateTarget?(): string;
	/** 工具栏吸附位置：左右为竖排，上下为横排 */
	getToolbarPos?(): ToolbarPos;
	saveToolbarPos?(pos: ToolbarPos): void;
	/** 用户自定义的批注者姓名（留空则由引擎取系统用户名） */
	getAuthor?(): string;
	/** 整体替换批注列表（撤销用） */
	replaceAnnotations?(list: PDFAnnotation[]): void;
	/** 通知侧边栏重绘 */
	refreshSidebar?(): void;
	/** 工具按钮顺序（拖动排序后持久化） */
	getToolOrder?(): string[];
	saveToolOrder?(order: string[]): void;
	/** 当前线宽（记忆上次选择，下次打开沿用） */
	getStrokeWidth?(): number | null;
	saveStrokeWidth?(w: number): void;
	/** 右侧批注栏宽度（可拖拽调整） */
	getCardWidth?(): number | null;
	saveCardWidth?(w: number): void;
}

export interface ToolbarPos {
	side: 'left' | 'right' | 'top' | 'bottom';
	top: number;
	left: number;
}

export type EditTool = EditObjType | 'select';

interface PageBox {
	index: number;
	el: HTMLElement;
	canvas: HTMLCanvasElement | null;
	textLayerEl: HTMLElement;
	annLayer: HTMLElement;
	editLayer: HTMLElement;
	captureEl: HTMLElement;
	liveLayer: HTMLElement;
	width1: number;
	height1: number;
	rendered: boolean;
	rendering: boolean;
	token: number;
}

const MIN_PAGE_WIDTH = 320;
/** 卡片与页面右缘之间的引线通道（尽可能窄，给正文让位） */
const CARD_GAP = 8;

export class PDFEngine {
	private root: HTMLElement;
	private host: EngineHost;

	private toolbarEl: HTMLElement;
	private stageEl: HTMLElement;
	private docEl: HTMLElement;
	private marginLayer: HTMLElement;
	private connectorSvg: SVGSVGElement;
	private hudEl: HTMLElement;
	private popupEl: HTMLElement | null = null;

	pdfDoc: any = null;
	private originalBytes: Uint8Array | null = null;
	private pages: PageBox[] = [];
	private scale = 1;
	private zoom = 1;
	private token = 0;
	private destroyed = false;
	private queue = new Set<number>();
	private pumping = false;
	private io: IntersectionObserver | null = null;

	/** 默认是「选择文本」——只选区、不自动生成批注，是否高亮由用户点浮动条决定 */
	tool: ToolId = 'textselect';
	stampKey = 'approved';
	/** 手绘 / 形状描边线宽 */
	strokeWidth = 2.4;
	/** 便签卡片当前实例 */
	private noteCardEl: HTMLElement | null = null;
	colorKey = 'yellow';
	private displayMode: DisplayMode = 'margin';
	private activePopupAnno: PDFAnnotation | null = null;
	private saveTimer = 0;
	private currentPage = 1;
	private onScrollRaf = 0;
	/** 当前已应用的页边留白，用于判断是否需要重排 */
	private appliedGutters = { left: 0, right: 0 };
	/** 页边卡片槽位：横向滚动时据此把卡片重新钉回视野 */
	private marginSlots: { anno: PDFAnnotation; card: HTMLElement; top: number; h: number; pageRight: number; cardW: number }[] = [];

	// 编辑模式
	editMode = false;
	editTool: EditTool = 'select';
	editObjs: EditObj[] = [];
	selectedEditId: string | null = null;
	pendingImage: string | null = null;
	/** 撤销栈：同时快照「编辑对象」与「批注」，一次撤销覆盖两类操作 */
	private undoStack: { objs: EditObj[]; annos: PDFAnnotation[] }[] = [];

	constructor(root: HTMLElement, host: EngineHost) {
		this.root = root;
		this.host = host;
		this.displayMode = host.getDisplayMode();
		// 沿用上次选的线宽（没有则用默认 2.4）
		const savedW = host.getStrokeWidth?.();
		if (typeof savedW === 'number' && savedW > 0) this.strokeWidth = savedW;

		root.classList.add('pa-root');
		root.dataset.tool = this.tool;

		this.toolbarEl = root.createDiv({ cls: 'pa-toolbar' });
		this.stageEl = root.createDiv({ cls: 'pa-stage' });
		// Obsidian 全局 body 为 user-select:none，这里显式恢复，保证 PDF 文字可被框选
		this.stageEl.style.userSelect = 'text';
		(this.stageEl.style as any).webkitUserSelect = 'text';
		this.docEl = this.stageEl.createDiv({ cls: 'pa-doc' });
		this.marginLayer = this.docEl.createDiv({ cls: 'pa-margins' });
		this.connectorSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		this.connectorSvg.setAttribute('class', 'pa-connectors');
		this.docEl.appendChild(this.connectorSvg);
		this.hudEl = root.createDiv({ cls: 'pa-hud' });

		this.buildToolbar();
		this.buildHud();
		this.bindStageEvents();
	}

	/* ---------------- 生命周期 ---------------- */

	async load() {
		bootWorker();
		this.stageEl.addClass('pa-loading');
		try {
			const buf = await this.host.getPdfData();
			this.originalBytes = new Uint8Array(buf.slice(0));
			const read = this.host.readAsset;
			const task = (pdfjsLib as any).getDocument({
				data: new Uint8Array(buf),
				cMapUrl: 'cmaps/',
				cMapPacked: true,
				CMapReaderFactory: makeCMapFactory(read),
				standardFontDataUrl: 'standard_fonts/',
				StandardFontDataFactory: makeFontFactory(read),
				useSystemFonts: true,
				isEvalSupported: true,
				enableXfa: true,
			});
			this.pdfDoc = await task.promise;
		} catch (e) {
			this.stageEl.removeClass('pa-loading');
			this.host.log?.('engine: pdf open failed ' + (e?.stack ?? e));
			this.showError(e);
			return;
		}
		if (this.destroyed) return;
		await this.buildPages();
		this.stageEl.removeClass('pa-loading');
		this.layout(false);
		const initial = this.host.getInitialPage?.() ?? 1;
		if (initial > 1) this.scrollToPage(initial);
		this.syncHud();
	}

	destroy() {
		this.destroyed = true;
		if (this.onScrollRaf) cancelAnimationFrame(this.onScrollRaf);
		this.io?.disconnect();
		this.clearAutoSave();
		window.removeEventListener('resize', this.onResize);
		try {
			this.pdfDoc?.destroy?.();
		} catch (e) {
			/* ignore */
		}
		this.pdfDoc = null;
		this.pages = [];
	}

	async getOriginalBytes(): Promise<Uint8Array> {
		if (this.originalBytes) return this.originalBytes;
		const buf = await this.host.getPdfData();
		this.originalBytes = new Uint8Array(buf.slice(0));
		return this.originalBytes;
	}

	/* ---------------- 工具与缩放 ---------------- */

	setTool(tool: ToolId) {
		this.tool = tool;
		this.root.dataset.tool = tool;
		this.toolbarEl.querySelectorAll('.pa-tool[data-tool]').forEach((el) => {
			(el as HTMLElement).toggleClass('is-active', (el as HTMLElement).dataset.tool === tool);
		});
		const hit = tool === 'select' || tool === 'eraser';
		this.stageEl.toggleClass('pa-hitmode', hit);
	}

	setStamp(key: string) {
		this.stampKey = key;
		this.setTool('stamp');
	}

	setColor(key: string) {
		this.colorKey = key;
		this.toolbarEl.querySelectorAll('.pa-swatch').forEach((el) => {
			(el as HTMLElement).toggleClass('is-active', (el as HTMLElement).dataset.color === key);
		});
		const btn = this.toolbarEl.querySelector('.pa-color-btn') as HTMLElement | null;
		if (btn) btn.style.setProperty('--dot', paletteOf(key).ink);
		if (this.activePopupAnno) {
			this.activePopupAnno.color = key;
			this.activePopupAnno.updatedAt = Date.now();
			this.host.updateAnnotation(this.activePopupAnno);
			this.refresh();
		}
	}

	setZoom(z: number) {
		const next = clamp(z, 0.4, 4);
		if (Math.abs(next - this.zoom) < 0.001) return;
		this.zoom = next;
		this.layout(true);
	}

	fitWidth() {
		this.zoom = 1;
		this.layout(true);
	}

	getZoom() {
		return this.zoom;
	}

	getScale() {
		return this.scale;
	}

	getPageCount() {
		return this.pages.length;
	}

	refresh() {
		this.renderAllAnnotations();
		this.renderEditObjects();
		this.renderMargins();
	}

	scrollToAnnotation(id: string) {
		const a = this.host.getAnnotations().find((x) => x.id === id);
		if (!a) return;
		const box = this.pages[a.page - 1];
		if (!box) return;
		const r = a.rects[0];
		const top = box.el.offsetTop + (r ? r.y * box.el.offsetHeight : 0) - 120;
		this.stageEl.scrollTo({ top, behavior: 'smooth' });
		this.enqueue(a.page - 1);
		window.setTimeout(() => {
			this.renderAnnotations(a.page - 1);
			this.flash(id);
		}, 260);
	}

	scrollToPage(page: number) {
		const box = this.pages[clamp(page, 1, this.pages.length) - 1];
		if (!box) return;
		this.stageEl.scrollTo({ top: Math.max(0, box.el.offsetTop - 12), behavior: 'auto' });
		this.enqueue(box.index);
	}

	getCurrentPage() {
		return this.currentPage;
	}

	editAnnotation(id: string) {
		const a = this.host.getAnnotations().find((x) => x.id === id);
		if (!a) return;
		this.scrollToAnnotation(id);
		window.setTimeout(() => this.openAnnotationCard(a, null), 240);
	}

	private showError(e: any) {
		const box = this.stageEl.createDiv({ cls: 'pa-error' });
		box.createDiv({ cls: 'pa-error-title', text: 'PDF 无法打开' });
		box.createDiv({ cls: 'pa-error-body', text: String(e?.message ?? e) });
		const row = box.createDiv({ cls: 'pa-error-actions' });
		if (this.host.openNativeView) {
			const b2 = row.createEl('button', { cls: 'pa-btn', text: '切回 Obsidian 原生视图' });
			b2.addEventListener('click', () => this.host.openNativeView?.());
		}
		if (this.host.openExternal) {
			const btn = row.createEl('button', { cls: 'pa-btn', text: '用系统默认程序打开' });
			btn.addEventListener('click', () => this.host.openExternal?.());
		}
	}

	/* ---------------- 页面构建 ---------------- */

	private async buildPages() {
		const first = await this.pdfDoc.getPage(1);
		const vp1 = first.getViewport({ scale: 1 });
		for (let i = 0; i < this.pdfDoc.numPages; i++) {
			const page = i === 0 ? first : await this.pdfDoc.getPage(i + 1);
			const vp = page.getViewport({ scale: 1 });
			const el = this.docEl.createDiv({ cls: 'pa-page' });
			el.dataset.page = String(i + 1);
			const textLayerEl = el.createDiv({ cls: 'pa-textLayer' });
			textLayerEl.style.userSelect = 'text';
			(textLayerEl.style as any).webkitUserSelect = 'text';
			const annLayer = el.createDiv({ cls: 'pa-ann-layer' });
			const editLayer = el.createDiv({ cls: 'pa-edit-layer' });
			const captureEl = el.createDiv({ cls: 'pa-capture' });
			const liveLayer = el.createDiv({ cls: 'pa-live' });
			const box: PageBox = {
				index: i,
				el,
				canvas: null,
				textLayerEl,
				annLayer,
				editLayer,
				captureEl,
				liveLayer,
				width1: vp.width,
				height1: vp.height,
				rendered: false,
				rendering: false,
				token: 0,
			};
			el.style.width = `${Math.round(vp1.width)}px`;
			el.style.height = `${Math.round(vp.height)}px`;
			this.pages.push(box);
			this.bindPageDraw(box);
		}
		this.io = new IntersectionObserver(
			(entries) => {
				for (const en of entries) {
					if (!en.isIntersecting) continue;
					this.enqueue(Number((en.target as HTMLElement).dataset.page) - 1);
				}
			},
			{ root: this.stageEl, rootMargin: '600px 0px' }
		);
		this.pages.forEach((b) => this.io!.observe(b.el));
	}

	private enqueue(i: number) {
		if (i < 0 || i >= this.pages.length) return;
		if (this.pages[i].rendered) return;
		this.queue.add(i);
		void this.pump();
	}

	private async pump() {
		if (this.pumping || this.destroyed) return;
		this.pumping = true;
		try {
			while (this.queue.size && !this.destroyed) {
				const list = [...this.queue].sort(
					(a, b) => Math.abs(a - (this.currentPage - 1)) - Math.abs(b - (this.currentPage - 1))
				);
				const idx = list[0];
				this.queue.delete(idx);
				await this.renderPage(idx);
			}
		} finally {
			this.pumping = false;
		}
	}

	private async renderPage(idx: number): Promise<void> {
		const box = this.pages[idx];
		if (!box || box.rendered || box.rendering || this.destroyed) return;
		box.rendering = true;
		const myToken = ++this.token;
		box.token = myToken;
		try {
			const page = await this.pdfDoc.getPage(idx + 1);
			if (this.destroyed || box.token !== myToken) return;

			const viewport = page.getViewport({ scale: this.scale });
			const dpr = window.devicePixelRatio || 1;
			const cssW = Math.floor(viewport.width);
			const cssH = Math.floor(viewport.height);

			let canvas = box.canvas;
			if (!canvas) {
				canvas = document.createElement('canvas');
				canvas.className = 'pa-canvas';
				box.el.insertBefore(canvas, box.el.firstChild);
				box.canvas = canvas;
			}
			canvas.width = Math.floor(cssW * dpr);
			canvas.height = Math.floor(cssH * dpr);
			canvas.style.width = `${cssW}px`;
			canvas.style.height = `${cssH}px`;
			const ctx = canvas.getContext('2d', { alpha: false })!;
			ctx.save();
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			ctx.restore();

			await page.render({
				canvasContext: ctx,
				viewport,
				transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
			}).promise;
			if (this.destroyed || box.token !== myToken) return;

			box.textLayerEl.innerHTML = '';
			box.textLayerEl.style.setProperty('--scale-factor', String(viewport.scale));
			box.textLayerEl.style.width = `${cssW}px`;
			box.textLayerEl.style.height = `${cssH}px`;
			const textContent = await page.getTextContent();
			if (this.destroyed || box.token !== myToken) return;
			await (pdfjsLib as any).renderTextLayer({
				textContentSource: textContent,
				container: box.textLayerEl,
				viewport,
				textDivs: [],
			}).promise;

			// pdf.js 会留下零宽的空 span（多为空白字符占位）：它们既干扰命中，
			// 选中时还会在页边画出一条竖线，这里直接清掉
			box.textLayerEl.querySelectorAll('span').forEach((el) => {
				if (!(el.textContent ?? '').length && el.getBoundingClientRect().width < 1) el.remove();
			});

			box.rendered = true;
			this.renderAnnotations(idx);
			this.renderEditObjects(idx);
			this.renderMargins();
		} catch (e: any) {
			console.error('[PDF Annotator] render page failed', idx + 1, e);
			this.host.log?.(`page ${idx + 1} render FAILED: ${e?.message ?? e}`);
		} finally {
			box.rendering = false;
		}
	}

	/* ---------------- 布局 ---------------- */

	layout(refresh: boolean) {
		const stageW = this.stageEl.clientWidth || 800;
		const base = this.pages[0]?.width1 ?? 600;
		const gutters = this.gutterWidth();
		const avail = Math.max(MIN_PAGE_WIDTH, stageW - 56 - gutters.left - gutters.right);
		this.scale = (avail / base) * this.zoom;

		this.docEl.style.paddingLeft = `${gutters.left}px`;
		this.docEl.style.paddingRight = `${gutters.right}px`;
		this.appliedGutters = { left: gutters.left, right: gutters.right };

		for (const box of this.pages) {
			const w = Math.floor(box.width1 * this.scale);
			const h = Math.floor(box.height1 * this.scale);
			box.el.style.width = `${w}px`;
			box.el.style.height = `${h}px`;
			box.textLayerEl.innerHTML = '';
			box.annLayer.innerHTML = '';
			box.editLayer.innerHTML = '';
			box.liveLayer.innerHTML = '';
			if (box.canvas) {
				box.canvas.width = 0;
				box.canvas.height = 0;
				box.canvas.remove();
				box.canvas = null;
			}
			box.rendered = false;
			box.token = ++this.token;
		}
		this.queue.clear();
		this.renderVisible();
		this.renderEditObjects();
		this.renderMargins();
		this.syncHud();
	}

	private renderVisible() {
		const vh = this.stageEl.clientHeight;
		const st = this.stageEl.scrollTop;
		for (const box of this.pages) {
			const top = box.el.offsetTop;
			if (top + box.el.offsetHeight > st - 600 && top < st + vh + 600) this.enqueue(box.index);
		}
	}

	/**
	 * 页边卡片宽度：按「当前 PDF 视图宽度」自适应，而不是固定值。
	 * 视图越宽卡片越宽（上限 240），视图越窄卡片越窄（下限 104），
	 * 保证缩放后卡片始终在视野中，不会把正文挤出屏幕。
	 */
	private cardWidth() {
		const saved = this.host.getCardWidth?.();
		if (typeof saved === 'number' && saved > 0) return Math.round(saved);
		// 没有保存过时用视口自适应值：放大时收窄、缩小时放宽
		const stageW = this.stageEl.clientWidth || 900;
		return Math.round(clamp(((stageW - 56) * 0.15) / Math.max(0.5, this.zoom), 120, 240));
	}

	/**
	 * 横向滚动 / 缩放后，把卡片钉在「当前可见的右边缘」：
	 * 页面放大到超过视口宽时，卡片不再被推到屏幕外。
	 */
	private repinMarginCards() {
		if (!this.marginSlots.length) return;
		const stageRect = this.stageEl.getBoundingClientRect();
		const docLeft = this.docEl.getBoundingClientRect().left;
		const visibleRightDoc = stageRect.left + this.stageEl.clientWidth - 8 - docLeft;
		let moved = false;
		for (const s of this.marginSlots) {
			// 只在页面超出视口时才把卡片拉回可见右缘；正常情况下卡片留在自己的独立栏位里
			const left = Math.min(s.pageRight + CARD_GAP, visibleRightDoc - s.cardW - 4);
			const cur = parseFloat(s.card.style.left) || 0;
			if (Math.abs(cur - left) > 0.5) {
				s.card.style.left = `${Math.round(left)}px`;
				moved = true;
			}
		}
		if (moved) {
			this.connectorSvg.innerHTML = '';
			for (const s of this.marginSlots) this.drawConnector(s, 'right');
		}
	}

	private gutterWidth() {
		if (this.displayMode === 'sidebar') return { left: 0, right: 0 };
		if (!this.host.getAnnotations().length) return { left: 0, right: 0 };
		// 右侧是独立栏位（与左侧 Obsidian 侧栏一样），卡片不压在 PDF 正文上。
		// 宽度尽量收紧，只放得下卡片与一条窄引线通道。
		return { left: 0, right: this.cardWidth() + CARD_GAP + 4 };
	}

	/* ---------------- 工具按钮拖动排序 ---------------- */

	/** 按设置的顺序重排工具按钮（未记录的保持原序排在后面） */
	applyToolOrder() {
		const order = this.host.getToolOrder?.() ?? [];
		if (!order.length) return;
		const first = this.toolbarEl.querySelector('.pa-tool[data-tool]') as HTMLElement | null;
		if (!first) return;
		const map = new Map<string, HTMLElement>();
		this.toolbarEl.querySelectorAll('.pa-tool[data-tool]').forEach((el) => {
			const k = (el as HTMLElement).dataset.tool;
			if (k) map.set(k, el as HTMLElement);
		});
		for (const id of order) {
			const el = map.get(id);
			if (el) this.toolbarEl.insertBefore(el, first);
		}
	}

	/** 按住工具图标拖动即可调换前后位置，松手后记住顺序 */
	private bindToolReorder() {
		let dragEl: HTMLElement | null = null;
		this.toolbarEl.querySelectorAll('.pa-tool[data-tool]').forEach((node) => {
			const el = node as HTMLElement;
			el.setAttribute('draggable', 'true');
			el.addEventListener('dragstart', (e) => {
				dragEl = el;
				el.addClass('is-dragging-item');
				try {
					e.dataTransfer?.setData('text/plain', el.dataset.tool ?? '');
					if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
				} catch {
					/* ignore */
				}
			});
			el.addEventListener('dragend', () => {
				el.removeClass('is-dragging-item');
				dragEl = null;
				this.saveToolOrder();
			});
			el.addEventListener('dragover', (e) => {
				if (!dragEl || dragEl === el) return;
				e.preventDefault();
				const horizontal = this.toolbarEl.dataset.orient === 'h';
				const r = el.getBoundingClientRect();
				const after = horizontal ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
				el.parentElement?.insertBefore(dragEl, after ? el.nextSibling : el);
			});
		});
	}

	private saveToolOrder() {
		const order: string[] = [];
		this.toolbarEl.querySelectorAll('.pa-tool[data-tool]').forEach((el) => {
			const k = (el as HTMLElement).dataset.tool;
			if (k) order.push(k);
		});
		this.host.saveToolOrder?.(order);
		this.host.toast('工具顺序已保存');
	}

	/* ---------------- 工具栏 ---------------- */

	private buildToolbar() {
		// 拖动手柄：整条工具栏可自由摆放，松手吸附左右边缘（Drawboard 式浮动工具条）
		const grip = this.toolbarEl.createDiv({ cls: 'pa-grip' });
		this.setIconEl(grip, 'grip-vertical');
		grip.setAttribute('aria-label', '拖动工具栏（可放在任意位置，双击折叠）');
		this.bindToolbarDrag(grip);
		this.applyToolbarPos();

		const colorBtn = this.toolbarEl.createDiv({ cls: 'pa-tool pa-color-btn' });
		colorBtn.style.setProperty('--dot', paletteOf(this.colorKey).ink);
		colorBtn.setAttribute('aria-label', '颜色');
		colorBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.togglePalette(colorBtn);
		});

		this.toolbarEl.createDiv({ cls: 'pa-divider' });

		for (const t of TOOLS) {
			const btn = this.toolbarEl.createDiv({ cls: 'pa-tool' });
			btn.dataset.tool = t.id;
			btn.setAttribute('aria-label', `${t.label} · ${t.hint}`);
			this.setIconEl(btn, t.icon);
			btn.toggleClass('is-active', t.id === this.tool);
			btn.addEventListener('click', () => {
				if (t.id === 'stamp') {
					this.openStampPicker();
					return;
				}
				this.setTool(t.id);
			});

			// 线宽收在工具内部：有粗细概念的工具右下角带一个小三角，
			// 点它就地弹出线宽（同时激活该工具），不再单独占一个工具位。
			if (WIDTH_TOOLS.includes(t.id)) {
				btn.addClass('has-width');
				const caret = btn.createSpan({ cls: 'pa-tool-caret' });
				caret.setAttribute('aria-label', `${t.label}线宽 ${this.strokeWidth}px`);
				caret.addEventListener('dragstart', (e) => e.stopPropagation());
				caret.addEventListener('click', (e) => {
					e.stopPropagation();
					// 只开线宽面板，不切换工具：它是这个工具的"设置"，不是另一个工具
					this.toggleWidthPicker(btn);
				});
			}
		}
		this.applyToolOrder();
		this.bindToolReorder();

		this.toolbarEl.createDiv({ cls: 'pa-divider' });

		const undoBtn = this.toolbarEl.createDiv({ cls: 'pa-tool pa-undo-btn is-disabled' });
		undoBtn.setAttribute('aria-label', '撤销（Ctrl/⌘+Z）');
		this.setIconEl(undoBtn, 'undo-2');
		undoBtn.addEventListener('click', () => this.undo());

		const editBtn = this.toolbarEl.createDiv({ cls: 'pa-tool' });
		editBtn.setAttribute('aria-label', '编辑 PDF：加文字、图片、形状、涂白、签名');
		this.setIconEl(editBtn, 'square-pen');
		editBtn.addEventListener('click', () => {
			if (!this.host.enterEdit) return;
			this.host.enterEdit();
		});

		const collapseBtn = this.toolbarEl.createDiv({ cls: 'pa-tool pa-collapse-btn' });
		collapseBtn.setAttribute('aria-label', '折叠 / 展开工具栏');
		this.setIconEl(collapseBtn, 'chevrons-left');
		collapseBtn.addEventListener('click', () => {
			this.toolbarEl.toggleClass('is-collapsed', !this.toolbarEl.hasClass('is-collapsed'));
			this.setIconEl(collapseBtn, this.toolbarEl.hasClass('is-collapsed') ? 'chevrons-right' : 'chevrons-left');
		});

		const displayBtn = this.toolbarEl.createDiv({ cls: 'pa-tool' });
		displayBtn.setAttribute('aria-label', '切换批注展示：页边卡片 / 侧栏列表 / 两者');
		this.setIconEl(displayBtn, this.displayMode === 'margin' ? 'panel-right' : this.displayMode === 'sidebar' ? 'list' : 'columns-2');
		displayBtn.addEventListener('click', () => {
			const order: DisplayMode[] = ['margin', 'sidebar', 'both'];
			const next = order[(order.indexOf(this.displayMode) + 1) % order.length];
			this.displayMode = next;
			this.host.setDisplayMode(next);
			this.host.toast(`批注展示：${{ margin: '页边卡片', sidebar: '侧栏列表', both: '页边 + 侧栏' }[next]}`);
			this.setIconEl(displayBtn, next === 'margin' ? 'panel-right' : next === 'sidebar' ? 'list' : 'columns-2');
			this.layout(true);
			if (next !== 'margin') this.host.openSidebar();
		});

		const sideBtn = this.toolbarEl.createDiv({ cls: 'pa-tool' });
		sideBtn.setAttribute('aria-label', '打开批注侧栏');
		this.setIconEl(sideBtn, 'list-tree');
		sideBtn.addEventListener('click', () => this.host.openSidebar());

		const exportBtn = this.toolbarEl.createDiv({ cls: 'pa-tool' });
		exportBtn.setAttribute('aria-label', '导出批注为 Markdown 笔记');
		this.setIconEl(exportBtn, 'file-down');
		exportBtn.addEventListener('click', () => this.host.exportNotes());

		this.setTool(this.tool);
		this.refreshToolbarState();
	}

	/** 应用已保存的工具栏位置（四边吸附；左右竖排、上下横排） */
	private applyToolbarPos() {
		const pos: ToolbarPos = this.host.getToolbarPos?.() ?? { side: 'left', top: 96, left: 120 };
		const orient = pos.side === 'top' || pos.side === 'bottom' ? 'h' : 'v';
		this.toolbarEl.dataset.side = pos.side;
		this.toolbarEl.dataset.orient = orient;

		const st = this.toolbarEl.style;
		st.left = st.right = st.top = st.bottom = 'auto';

		if (orient === 'v') {
			if (pos.side === 'right') st.right = '12px';
			else st.left = '12px';
			st.top = `${Math.max(8, pos.top)}px`;
		} else {
			if (pos.side === 'bottom') st.bottom = '12px';
			else st.top = '12px';
			st.left = `${Math.max(8, pos.left)}px`;
		}
	}

	/** 供设置面板在外部重置位置后调用 */
	applyToolbarPosPublic() {
		this.applyToolbarPos();
	}

	/** 拖动工具栏：自由拖动，松手后吸附到最近的一条边并记忆位置 */
	private bindToolbarDrag(handle: HTMLElement) {
		const onDown = (e: PointerEvent) => {
			if (e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			const rootR = this.root.getBoundingClientRect();
			const tbR = this.toolbarEl.getBoundingClientRect();
			const offX = e.clientX - tbR.left;
			const offY = e.clientY - tbR.top;
			this.toolbarEl.addClass('is-dragging');
			const move = (ev: PointerEvent) => {
				const left = ev.clientX - rootR.left - offX;
				const top = ev.clientY - rootR.top - offY;
				const st = this.toolbarEl.style;
				st.right = st.bottom = 'auto';
				st.left = `${Math.round(left)}px`;
				st.top = `${Math.round(Math.max(2, Math.min(top, rootR.height - 48)))}px`;
			};
			const up = () => {
				window.removeEventListener('pointermove', move);
				window.removeEventListener('pointerup', up);
				this.toolbarEl.removeClass('is-dragging');
				const r = this.toolbarEl.getBoundingClientRect();
				const cx = r.left - rootR.left + r.width / 2;
				const cy = r.top - rootR.top + r.height / 2;
				const dl = cx;
				const dr = rootR.width - cx;
				const dt = cy;
				const db = rootR.height - cy;
				const min = Math.min(dl, dr, dt, db);
				const side: ToolbarPos['side'] = min === dl ? 'left' : min === dr ? 'right' : min === dt ? 'top' : 'bottom';
				const pos: ToolbarPos = {
					side,
					top: Math.round(Math.max(8, r.top - rootR.top)),
					left: Math.round(Math.max(8, r.left - rootR.left)),
				};
				this.host.saveToolbarPos?.(pos);
				this.applyToolbarPos();
			};
			window.addEventListener('pointermove', move);
			window.addEventListener('pointerup', up);
		};
		handle.addEventListener('pointerdown', onDown);
		handle.addEventListener('dblclick', () => {
			this.toolbarEl.toggleClass('is-collapsed', !this.toolbarEl.hasClass('is-collapsed'));
		});
	}

	private refreshToolbarState() {		this.toolbarEl.querySelectorAll('.pa-tool[data-tool]').forEach((el) => {
			(el as HTMLElement).toggleClass('is-active', (el as HTMLElement).dataset.tool === this.tool);
		});
	}

	private setIconEl(el: HTMLElement, icon: string) {
		try {
			setIcon(el, icon);
			if (!el.firstChild) el.setText(ICON_FALLBACK[icon] ?? '•');
		} catch (e) {
			el.setText(ICON_FALLBACK[icon] ?? '•');
		}
	}

	private togglePalette(anchor: HTMLElement) {
		const old = this.root.querySelector('.pa-palette');
		if (old) {
			old.remove();
			return;
		}
		const pop = this.root.createDiv({ cls: 'pa-palette' });
		for (const p of PALETTE) {
			const dot = pop.createDiv({ cls: 'pa-swatch' });
			dot.dataset.color = p.key;
			dot.style.setProperty('--c', p.fill);
			dot.toggleClass('is-active', p.key === this.colorKey);
			dot.setAttribute('aria-label', p.label);
			dot.addEventListener('click', () => {
				this.setColor(p.key);
				pop.remove();
			});
		}
		this.placePopover(pop, anchor);
	}

	setStrokeWidth(w: number) {
		this.strokeWidth = w;
		// 每个带线宽的工具都同步提示
		this.toolbarEl.querySelectorAll('.pa-tool.has-width .pa-tool-caret').forEach((el) => {
			const label = (el.parentElement?.getAttribute('aria-label') ?? '').split(' ')[0];
			el.setAttribute('aria-label', `${label}线宽 ${w}px`);
		});
		this.root.querySelectorAll('.pa-width-item').forEach((el) => {
			(el as HTMLElement).toggleClass('is-active', Number((el as HTMLElement).dataset.w) === w);
		});
		this.host.saveStrokeWidth?.(w);
		this.host.toast(`线宽 ${w}px`);
	}

	private toggleWidthPicker(anchor: HTMLElement) {
		const old = this.root.querySelector('.pa-width-pop');
		if (old) {
			old.remove();
			return;
		}
		const pop = this.root.createDiv({ cls: 'pa-width-pop' });
		pop.createDiv({ cls: 'pa-stamp-title', text: '线宽' });
		for (const w of WIDTH_STEPS) {
			const item = pop.createDiv({ cls: 'pa-width-item' });
			item.dataset.w = String(w);
			item.toggleClass('is-active', w === this.strokeWidth);
			const line = item.createDiv({ cls: 'pa-width-line' });
			line.style.height = `${w}px`;
			item.createSpan({ cls: 'pa-width-num', text: `${w}` });
			item.addEventListener('click', () => {
				this.setStrokeWidth(w);
				pop.remove();
			});
		}
		this.placePopover(pop, anchor);
	}

	/* ---------------- 便签卡片（UPDF 形式） ---------------- */

	private userName(): string {
		const custom = (this.host.getAuthor?.() ?? '').trim();
		if (custom) return custom;
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const os = require('os');
			const n = os.userInfo?.().username;
			if (n) return String(n);
		} catch (e) {
			/* ignore */
		}
		return '我';
	}

	private fmtTime(ts: number): string {
		const d = new Date(ts || Date.now());
		const p2 = (n: number) => String(n).padStart(2, '0');
		return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
	}

	/**
	 * 批注编辑卡片（UPDF 便签形式）：黄色大卡片、作者/时间、原文只读区、
	 * 大输入框、配色与删除。所有批注类型共用，点击已有批注即打开这里。
	 */
	openNoteCard(anno: PDFAnnotation, at?: { x: number; y: number }) {
		this.noteCardEl?.remove();
		const card = this.root.createDiv({ cls: 'pa-note' });
		this.noteCardEl = card;

		const paint = (a: PDFAnnotation) => {
			const p = paletteOf(a.color);
			card.style.setProperty('--fill', p.fill);
			card.style.setProperty('--ink', p.ink);
		};
		paint(anno);

		const head = card.createDiv({ cls: 'pa-note-head' });
		head.createSpan({ cls: 'pa-note-title', text: anno.type === 'note' ? '附注' : `${TYPE_LABEL[anno.type]} · 第 ${anno.page} 页` });
		const close = head.createDiv({ cls: 'pa-note-close' });
		this.setIconEl(close, 'x');
		close.setAttribute('aria-label', '关闭批注卡片');
		close.addEventListener('click', (e) => {
			e.stopPropagation();
			card.remove();
			if (this.noteCardEl === card) this.noteCardEl = null;
		});

		const body = card.createDiv({ cls: 'pa-note-body' });
		const meta = body.createDiv({ cls: 'pa-note-meta' });
		meta.createDiv({ cls: 'pa-note-who', text: anno.author || this.userName() });
		meta.createDiv({ cls: 'pa-note-when', text: this.fmtTime(anno.createdAt) });

		// 原文只读区：用户「点开批注是要看的」——高亮等批注必须能看到选中的原文
		if (anno.text) {
			const q = body.createDiv({ cls: 'pa-note-quote' });
			q.setText(anno.text);
			q.setAttribute('aria-label', '原文（只读）');
		}

		const ta = body.createEl('textarea', { cls: 'pa-note-ta' });
		ta.value = anno.note ?? '';
		ta.placeholder = '在此输入批注内容…';

		let timer = 0;
		ta.addEventListener('input', () => {
			if (timer) window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				const live = this.host.getAnnotations().find((x) => x.id === anno.id);
				if (!live) return;
				live.note = ta.value;
				live.updatedAt = Date.now();
				this.host.updateAnnotation(live);
				this.renderMargins();
			}, 320);
		});
		ta.addEventListener('pointerdown', (e) => e.stopPropagation());
		window.setTimeout(() => ta.focus(), 30);

		// 与图1一致的两个操作：复制原文+批注、写入笔记
		const acts = body.createDiv({ cls: 'pa-note-acts' });
		const mkAct = (label: string, fn: () => void) => {
			const b = acts.createEl('button', { cls: 'pa-note-act', text: label });
			b.addEventListener('click', (e) => {
				e.stopPropagation();
				fn();
			});
		};
		mkAct('读取原文 + 批注', () => {
			const live = this.host.getAnnotations().find((x) => x.id === anno.id) ?? anno;
			live.note = ta.value;
			this.host.updateAnnotation(live);
			this.host.copyText(markdownFor(live), '已复制：原文 + 批注');
		});
		mkAct('写入笔记', () => {
			const live = this.host.getAnnotations().find((x) => x.id === anno.id) ?? anno;
			live.note = ta.value;
			this.host.updateAnnotation(live);
			this.host.insertIntoNote?.(markdownFor(live));
			this.refresh();
		});

		const foot = card.createDiv({ cls: 'pa-note-foot' });

		const del = foot.createDiv({ cls: 'pa-note-del' });
		this.setIconEl(del, 'trash-2');
		del.setAttribute('aria-label', '删除批注');
		del.addEventListener('click', () => {
			this.host.removeAnnotation(anno.id);
			this.refresh();
			card.remove();
			this.noteCardEl = null;
		});

		const colors = foot.createDiv({ cls: 'pa-note-colors' });
		const redrawColors = (a: PDFAnnotation) => {
			colors.innerHTML = '';
			for (const pl of PALETTE) {
				const dot = colors.createDiv({ cls: 'pa-note-swatch' });
				dot.style.setProperty('--c', pl.fill);
				dot.toggleClass('is-active', pl.key === a.color);
				dot.setAttribute('aria-label', pl.label);
				dot.addEventListener('click', () => {
					const live = this.host.getAnnotations().find((x) => x.id === anno.id) ?? a;
					live.color = pl.key;
					live.updatedAt = Date.now();
					this.host.updateAnnotation(live);
					paint(live);
					redrawColors(live);
					this.renderAnnotations(live.page - 1);
					this.renderMargins();
				});
			}
		};
		redrawColors(anno);

		const rect = this.root.getBoundingClientRect();
		let left: number;
		let top: number;
		if (at) {
			left = at.x;
			top = at.y;
		} else {
			const box = this.pages[anno.page - 1];
			const r = anno.rects[0] ?? { x: 0.5, y: 0.5, w: 0, h: 0 };
			if (box) {
				const pr = box.el.getBoundingClientRect();
				left = pr.left - rect.left + r.x * pr.width + 24;
				top = pr.top - rect.top + r.y * pr.height - 10;
			} else {
				left = rect.width / 2 - 170;
				top = 90;
			}
		}
		// 卡片比纯便签更高（多了原文区与两个按钮），按实际尺寸夹在视口内
		left = Math.max(8, Math.min(left, rect.width - (card.offsetWidth || 340) - 8));
		top = Math.max(8, Math.min(top, rect.height - (card.offsetHeight || 420) - 8));
		card.style.left = `${Math.round(left)}px`;
		card.style.top = `${Math.round(top)}px`;
	}

	/** 统一打开批注编辑：永远是便签大卡片，不再是小白色 popup */
	/**
	 * 打开批注编辑卡片。
	 * 高亮/下划线/删除线/波浪线/框选/手绘/图章都是「标记」，不是批注：
	 * 没有批注正文时不弹框；只有写了批注内容（或本身就是便签）才打开卡片。
	 */
	private openAnnotationCard(anno: PDFAnnotation, anchor?: { clientX?: number; clientY?: number; fromEl?: HTMLElement } | null) {
		const isMark = ['highlight', 'underline', 'strikeout', 'squiggly', 'box', 'pen', 'stamp'].includes(anno.type);
		if (isMark && !(anno.note ?? '').trim()) return;
		const rr = this.root.getBoundingClientRect();
		let at: { x: number; y: number } | undefined;
		if (anchor?.fromEl) {
			const pr = anchor.fromEl.getBoundingClientRect();
			at = { x: pr.left - rr.left + 16, y: pr.top - rr.top - 12 };
		} else if (typeof anchor?.clientX === 'number' && typeof anchor?.clientY === 'number') {
			at = { x: anchor.clientX - rr.left + 12, y: anchor.clientY - rr.top + 12 };
		}
		this.openNoteCard(anno, at);
	}

	/* ---------------- 覆盖式改字（直接修改 PDF 原文） ---------------- */

	/**
	 * 从点击位置取出「整行」文字：位置、字号（换算成 PDF 点）、整行文字、底色。
	 *
	 * 为什么是整行而不是单个 span：PDF 内容流里的一条 Tj 通常就是一整行，
	 * 删除是按 Tj 粒度做的。若只取被点中的 span，就会出现「点了行中一个词，
	 * 整行原文被删掉、只剩新写的那个词」的事故。取整行后两者粒度一致。
	 */
	private pickTextAt(ev: PointerEvent, box: PageBox) {
		// 编辑模式下文字层是 pointer-events:none，elementFromPoint / caretRangeFromPoint
		// 都按命中测试走，打不到 span。这里直接按几何包含关系找 span，最稳。
		let span: HTMLElement | null = null;
		const x = ev.clientX;
		const y = ev.clientY;
		let bestArea = Infinity;
		let nearEl: HTMLElement | null = null;
		let nearDy = Infinity;
		box.textLayerEl?.querySelectorAll('span').forEach((el) => {
			const h = el as HTMLElement;
			const r = h.getBoundingClientRect();
			if (r.width < 1 || r.height < 1) return;
			if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) {
				const a = r.width * r.height;
				if (a < bestArea) {
					bestArea = a;
					span = h;
				}
				return;
			}
			// 点在行间空隙时，退一步取同一行最近的 span
			const dy = Math.abs((r.top + r.bottom) / 2 - y);
			if (dy <= r.height * 0.55 && dy < nearDy) {
				nearDy = dy;
				nearEl = h;
			}
		});
		if (!span) span = nearEl;
		if (!span) {
			const el = document.elementFromPoint(x, y) as HTMLElement | null;
			span = (el?.closest('.pa-textLayer span') as HTMLElement | null) ?? null;
		}
		if (!span) return null;
		const pr = box.el.getBoundingClientRect();
		const sr = span.getBoundingClientRect();
		if (sr.width < 1 || sr.height < 1) return null;

		const cy = (sr.top + sr.bottom) / 2;
		const tolY = Math.max(2, sr.height * 0.45);
		const same: { el: HTMLElement; r: DOMRect }[] = [];
		box.textLayerEl?.querySelectorAll('span').forEach((s) => {
			const h = s as HTMLElement;
			const r = h.getBoundingClientRect();
			if (r.width < 1 || r.height < 1) return;
			if (Math.abs((r.top + r.bottom) / 2 - cy) > tolY) return;
			if (r.right < pr.left || r.left > pr.right) return;
			same.push({ el: h, r });
		});
		same.sort((a, b) => a.r.left - b.r.left);

		const fsPx = parseFloat(getComputedStyle(span).fontSize) || 12;
		const fontSize = Math.max(4, Math.round((fsPx / (this.scale || 1)) * 10) / 10);

		// 拼整行文字：原文里的全角空格等符号原样保留，只有「几何上有空档
		// 但文字里没体现」时才补一个空格
		let text = '';
		let prevRight = 0;
		same.forEach((it, i) => {
			let t = it.el.textContent ?? '';
			if (i === 0) t = t.replace(/^\s+/, '');
			if (!t) return;
			if (i > 0 && it.r.left - prevRight > fsPx * 0.26 && !/\s$/.test(text) && !/^\s/.test(t)) text += ' ';
			text += t;
			prevRight = it.r.right;
		});
		text = text.replace(/\s+$/, '');
		if (!text) text = (span.textContent ?? '').trim();

		const left = same.length ? Math.min(...same.map((s) => s.r.left)) : sr.left;
		const right = same.length ? Math.max(...same.map((s) => s.r.right)) : sr.right;

		// 行带高度必须收紧到「一行」：同一基线上若干 span 的高度可能差很多
		// （上标、字号不同、拉丁字母 ascent 更大），直接取并集会让遮盖框
		// 溢到上下相邻行，落字也跟着偏——这是之前「改字很蠢」的根因。
		const hs = (same.length ? same.map((s) => s.r.height) : [sr.height]).filter((v) => v > 1).sort((a, b) => a - b);
		const hMed = hs.length ? hs[Math.floor(hs.length / 2)] : sr.height;
		const bandH = Math.min(hMed, fsPx * 1.32);
		const top = cy - bandH * 0.56;
		const bottom = cy + bandH * 0.44;

		const rect: NormRect = {
			x: clamp((left - pr.left) / pr.width, 0, 1),
			y: clamp((top - pr.top) / pr.height, 0, 1),
			w: clamp((right - left) / pr.width, 0.002, 1),
			h: clamp((bottom - top) / pr.height, 0.002, 1),
		};
		return {
			rect,
			fontSize,
			text,
			bg: this.sampleBg(box, rect),
			// 这一行由几段 span 组成 —— 写入时用来校验内容流定位是否可靠
			expect: Math.max(1, same.length),
		};
	}

	/** 采样文字块上沿的背景色，让遮盖块与页面底色一致（不是一律白） */
	private sampleBg(box: PageBox, r: NormRect): string {
		const cv = box.canvas;
		if (!cv) return '#ffffff';
		const ctx = cv.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | null;
		if (!ctx) return '#ffffff';
		try {
			const y = Math.max(0, Math.round(r.y * cv.height) - 3);
			const x0 = Math.max(0, Math.round(r.x * cv.width));
			const x1 = Math.min(cv.width - 1, Math.round((r.x + r.w) * cv.width));
			const w = Math.max(1, x1 - x0);
			const data = ctx.getImageData(x0, y, w, 1).data;
			let R = 0;
			let G = 0;
			let B = 0;
			let n = 0;
			for (let i = 0; i < data.length; i += 4) {
				R += data[i];
				G += data[i + 1];
				B += data[i + 2];
				n++;
			}
			if (!n) return '#ffffff';
			const hx = (v: number) => Math.round(v / n).toString(16).padStart(2, '0');
			return `#${hx(R)}${hx(G)}${hx(B)}`;
		} catch (e) {
			return '#ffffff';
		}
	}

	/* ---------------- 改字：就地编辑（像 UPDF 一样在原文位置直接改） ---------------- */

	/**
	 * 点一行文字 → 立刻在该行位置浮出一个可编辑框（外观已按最终写入的字号/宽度排好），
	 * 直接改完回车即生效，不用先弹面板。
	 */
	private startRetouchInline(info: {
		page: number;
		rect: NormRect;
		text: string;
		fontSize: number;
		bg: string;
		expect?: number;
	}) {
		this.pushUndo();
		const obj: EditObj = {
			id: uid(),
			page: info.page,
			type: 'retouch',
			rect: { ...info.rect },
			text: info.text,
			fontSize: info.fontSize,
			color: '#111111',
			bg: info.bg,
			expect: info.expect,
		};
		this.editObjs.push(obj);
		this.renderEditObjects(info.page - 1);
		this.beginInlineEdit(obj);
	}

	/** 就地编辑浮层：Enter 确认、Esc 取消、失焦即确认 */
	private beginInlineEdit(obj: EditObj) {
		this.root.querySelector('.pa-inline-edit')?.remove();
		const box = this.pages[obj.page - 1];
		if (!box) return;
		const el = box.editLayer.querySelector(`.pa-eobj[data-id="${obj.id}"]`) as HTMLElement | null;
		if (!el) return;

		const ed = this.root.createDiv({ cls: 'pa-inline-edit' });
		// 贴住那个对象在屏幕上的位置，并按写入端同样的字号/基线排版（所见即所写）
		const r = el.getBoundingClientRect();
		const rr = this.root.getBoundingClientRect();
		const sizePx = Math.max(7, (obj.fontSize ?? 11) * this.scale);
		ed.style.left = `${r.left - rr.left}px`;
		ed.style.top = `${r.top - rr.top}px`;
		ed.style.height = `${Math.max(sizePx + 2, r.height)}px`;
		ed.style.lineHeight = `${Math.max(sizePx + 2, r.height)}px`;
		ed.style.minWidth = `${Math.max(60, r.width)}px`;
		ed.style.fontSize = `${sizePx}px`;
		ed.style.fontFamily = '"SimHei","Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif';
		ed.style.background = obj.bg ?? '#ffffff';
		ed.style.color = obj.color ?? '#111111';
		ed.style.whiteSpace = 'pre';
		ed.contentEditable = 'true';
		ed.spellcheck = false;
		ed.setText(obj.text ?? '');

		const hint = this.root.createDiv({ cls: 'pa-inline-hint' });
		hint.setText('回车确认 · Esc 取消 · 直接输入即可替换本行');

		const placeHint = () => {
			const er = ed.getBoundingClientRect();
			hint.style.left = `${er.left - rr.left}px`;
			hint.style.top = `${er.bottom - rr.top + 4}px`;
		};
		window.setTimeout(() => {
			placeHint();
			ed.focus();
			const range = document.createRange();
			range.selectNodeContents(ed);
			const sel = window.getSelection();
			sel?.removeAllRanges();
			sel?.addRange(range);
		}, 20);

		let done = false;
		const finish = (commit: boolean) => {
			if (done) return;
			done = true;
			const text = (ed.innerText ?? '')
				.replace(/\r/g, '')
				.replace(/\n+/g, ' ')   // 写入端是单行，编辑器也压成单行，避免「写了多行、落字只有一行」
				.replace(/\s+$/, '');
			ed.remove();
			hint.remove();
			if (!commit) {
				this.editObjs = this.editObjs.filter((o) => o.id !== obj.id);
				this.undoStack.pop();
			} else if (!text.trim()) {
				// 清空 = 只抹掉这行
				obj.text = '';
			} else {
				obj.text = text;
			}
			this.renderEditObjects(obj.page - 1);
			this.selectEditObj(commit ? obj.id : null);
			this.host.toast(commit ? (obj.text ? '已替换本行（保存后写入 PDF）' : '已抹除本行') : '已取消');
		};

		ed.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				finish(true);
			} else if (e.key === 'Escape') {
				e.preventDefault();
				finish(false);
			}
			e.stopPropagation();
		});
		ed.addEventListener('blur', () => window.setTimeout(() => finish(true), 120));
		ed.addEventListener('input', placeHint);
	}

	/** 兜底面板：双击已有改字对象时打开，可调字号/底色/文字色 */
	private openRetouchPanel(info: {
		page: number;
		rect: NormRect;
		text: string;
		fontSize: number;
		bg: string;
		objId?: string;
	}) {
		this.root.querySelector('.pa-retouch')?.remove();
		const panel = this.root.createDiv({ cls: 'pa-retouch' });

		const head = panel.createDiv({ cls: 'pa-rt-head' });
		head.createSpan({ cls: 'pa-rt-title', text: `改字 · p.${info.page} · 整行` });
		const close = head.createDiv({ cls: 'pa-popup-close' });
		this.setIconEl(close, 'x');
		close.addEventListener('click', () => panel.remove());

		if (info.text) {
			const orig = panel.createDiv({ cls: 'pa-rt-orig' });
			orig.createSpan({ cls: 'pa-rt-label', text: '原文' });
			orig.createSpan({ cls: 'pa-rt-orig-text', text: info.text.slice(0, 200) });
		}

		const field = panel.createDiv({ cls: 'pa-rt-field' });
		field.createSpan({ cls: 'pa-rt-label', text: '新文字' });
		const ta = field.createEl('textarea', { cls: 'pa-rt-input' });
		ta.value = info.text ?? '';
		ta.placeholder = '在这行原文上直接改；清空则只抹掉这行';
		window.setTimeout(() => {
			ta.focus();
			ta.setSelectionRange(0, ta.value.length);
		}, 30);

		const row = panel.createDiv({ cls: 'pa-rt-row' });
		const fsWrap = row.createDiv({ cls: 'pa-rt-mini' });
		fsWrap.createSpan({ cls: 'pa-rt-label', text: '字号' });
		const fsInput = fsWrap.createEl('input', { cls: 'pa-rt-num' });
		fsInput.type = 'number';
		fsInput.min = '4';
		fsInput.max = '96';
		fsInput.step = '0.5';
		fsInput.value = String(Math.round(info.fontSize * 10) / 10);

		const bgWrap = row.createDiv({ cls: 'pa-rt-mini' });
		bgWrap.createSpan({ cls: 'pa-rt-label', text: '底色' });
		const bgInput = bgWrap.createEl('input', { cls: 'pa-rt-color' });
		bgInput.type = 'color';
		bgInput.value = info.bg;

		const fgWrap = row.createDiv({ cls: 'pa-rt-mini' });
		fgWrap.createSpan({ cls: 'pa-rt-label', text: '文字色' });
		const fgInput = fgWrap.createEl('input', { cls: 'pa-rt-color' });
		fgInput.type = 'color';
		fgInput.value = '#111111';

		const acts = panel.createDiv({ cls: 'pa-rt-acts' });
		const mkBtn = (label: string, primary: boolean, fn: () => void) => {
			const b = acts.createEl('button', { cls: primary ? 'pa-btn pa-btn-primary' : 'pa-btn', text: label });
			b.addEventListener('click', fn);
		};

		const commit = (onlyErase: boolean) => {
			const text = onlyErase ? '' : ta.value;
			const fs = Math.max(4, Number(fsInput.value) || info.fontSize);
			const bg = bgInput.value || info.bg;
			const fg = fgInput.value || '#111111';
			if (info.objId) {
				const o = this.editObjs.find((x) => x.id === info.objId);
				if (o) {
					o.text = text;
					o.fontSize = fs;
					o.bg = bg;
					o.color = fg;
				}
			} else {
				this.pushUndo();
				this.editObjs.push({
					id: uid(),
					page: info.page,
					type: 'retouch',
					rect: { ...info.rect },
					text,
					fontSize: fs,
					color: fg,
					bg,
				});
			}
			this.renderEditObjects(info.page - 1);
			panel.remove();
			this.host.toast(onlyErase ? '已抹除该处原文' : '已替换该处文字（保存后写入 PDF）');
		};

		mkBtn('应用', true, () => commit(false));
		mkBtn('仅抹除原文', false, () => commit(true));
		mkBtn('取消', false, () => panel.remove());

		const rr = this.root.getBoundingClientRect();
		panel.style.left = `${Math.round(Math.max(12, Math.min(rr.width / 2 - 200, rr.width - 424)))}px`;
		panel.style.top = '76px';
	}

	private openStampPicker() {		const old = this.root.querySelector('.pa-stamp-pop');
		if (old) {
			old.remove();
			return;
		}
		const pop = this.root.createDiv({ cls: 'pa-stamp-pop' });
		pop.createDiv({ cls: 'pa-stamp-title', text: '选择图章' });
		for (const s of STAMPS) {
			const item = pop.createDiv({ cls: 'pa-stamp-item' });
			item.style.setProperty('--ink', s.ink);
			item.setText(s.label);
			item.addEventListener('click', () => {
				this.stampKey = s.key;
				this.tool = 'stamp';
				this.root.dataset.tool = 'stamp';
				this.refreshToolbarState();
				pop.remove();
				this.host.toast(`图章「${s.label}」：在页面上点击放置`);
			});
		}
		const anchor = this.toolbarEl.querySelector('.pa-tool[data-tool="stamp"]') as HTMLElement | null;
		if (anchor) this.placePopover(pop, anchor);
	}

	private placePopover(pop: HTMLElement, anchor: HTMLElement) {
		const r = anchor.getBoundingClientRect();
		const rr = this.root.getBoundingClientRect();
		pop.style.left = `${r.right - rr.left + 10}px`;
		pop.style.top = `${clamp(r.top - rr.top - 20, 8, rr.height - 120)}px`;
		const closer = (ev: MouseEvent) => {
			if (!pop.contains(ev.target as Node)) {
				pop.remove();
				document.removeEventListener('mousedown', closer, true);
			}
		};
		document.addEventListener('mousedown', closer, true);
	}

	private buildHud() {
		const prev = this.hudEl.createDiv({ cls: 'pa-hud-btn' });
		this.setIconEl(prev, 'chevron-up');
		prev.setAttribute('aria-label', '上一页');
		prev.addEventListener('click', () => this.scrollToPage(this.currentPage - 1));

		const pageInfo = this.hudEl.createDiv({ cls: 'pa-hud-page' });
		const input = pageInfo.createEl('input', { cls: 'pa-page-input', attr: { type: 'text' } });
		input.value = '1';
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				const n = parseInt(input.value, 10);
				if (!isNaN(n)) this.scrollToPage(n);
				input.blur();
			}
		});
		pageInfo.createSpan({ cls: 'pa-hud-total', text: '/ 1' });

		const next = this.hudEl.createDiv({ cls: 'pa-hud-btn' });
		this.setIconEl(next, 'chevron-down');
		next.setAttribute('aria-label', '下一页');
		next.addEventListener('click', () => this.scrollToPage(this.currentPage + 1));

		this.hudEl.createDiv({ cls: 'pa-hud-sep' });

		const zo = this.hudEl.createDiv({ cls: 'pa-hud-btn' });
		this.setIconEl(zo, 'minus');
		zo.addEventListener('click', () => this.setZoom(this.zoom - 0.1));

		const zoomLabel = this.hudEl.createDiv({ cls: 'pa-hud-zoom' });
		zoomLabel.setText('100%');

		const zi = this.hudEl.createDiv({ cls: 'pa-hud-btn' });
		this.setIconEl(zi, 'plus');
		zi.addEventListener('click', () => this.setZoom(this.zoom + 0.1));

		const fit = this.hudEl.createDiv({ cls: 'pa-hud-btn' });
		this.setIconEl(fit, 'move-horizontal');
		fit.setAttribute('aria-label', '适应宽度');
		fit.addEventListener('click', () => this.fitWidth());
	}

	private syncHud() {
		const total = this.pages.length || 1;
		const pi = this.hudEl.querySelector('.pa-page-input') as HTMLInputElement | null;
		if (pi && document.activeElement !== pi) pi.value = String(this.currentPage);
		const totalEl = this.hudEl.querySelector('.pa-hud-total');
		if (totalEl) totalEl.setText(`/ ${total}`);
		const zoomEl = this.hudEl.querySelector('.pa-hud-zoom');
		if (zoomEl) zoomEl.setText(`${Math.round(this.zoom * 100)}%`);
	}

	/* ---------------- 事件 ---------------- */

	private bindStageEvents() {
		this.stageEl.addEventListener(
			'scroll',
			() => {
				if (this.onScrollRaf) return;
				this.onScrollRaf = requestAnimationFrame(() => {
					this.onScrollRaf = 0;
					this.updateCurrentPage();
					this.renderVisible();
					this.repinMarginCards();
				});
			},
			{ passive: true }
		);

		this.stageEl.addEventListener('mouseup', (ev) => {
			const t = ev.target as HTMLElement;
			if (t.closest('.pa-card, .pa-popup, .pa-margins')) return;
			if ((window as any).__PA_DEBUG__) {
				const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
				const pg = (el?.closest('.pa-page') as HTMLElement | null) ?? (t.closest('.pa-page') as HTMLElement | null);
				const pr = pg?.getBoundingClientRect();
				const sel = window.getSelection();
				this.host.log?.(
					`mouseup @${Math.round(ev.clientX)},${Math.round(ev.clientY)} tool=${this.tool} hit=${el?.tagName}.${String(el?.className || '').slice(0, 20)} page=${pg?.dataset.page ?? '-'} rect=${pr ? `${Math.round(pr.left)},${Math.round(pr.top)} ${Math.round(pr.width)}x${Math.round(pr.height)}` : 'none'} sel=${sel?.rangeCount ?? -1}/${sel?.isCollapsed}`
				);
			}
			window.setTimeout(() => this.handleSelection(), 0);
		});

		this.stageEl.addEventListener('click', (e) => {
			const t = e.target as HTMLElement;
			if (this.editMode) return;
			// 便签图标：任何工具下点击都打开便签卡片
			const pin = t.closest('.pa-ann-pin') as HTMLElement | null;
			if (pin?.dataset.id) {
				const a = this.host.getAnnotations().find((x) => x.id === pin.dataset.id);
				if (a) {
					const pr = pin.getBoundingClientRect();
					const rr = this.root.getBoundingClientRect();
					this.openNoteCard(a, { x: pr.left - rr.left + 22, y: pr.top - rr.top - 8 });
					return;
				}
			}
			if (this.tool === 'eraser') {
				const ann = t.closest('.pa-ann') as HTMLElement | null;
				if (ann?.dataset.id) {
					this.host.removeAnnotation(ann.dataset.id);
					this.refresh();
					this.closePopup();
					this.host.toast('已删除批注');
				}
				return;
			}
			// 点击页面上已有的批注框（高亮/下划线/框选/手绘…）一律弹出批注输入界面。
			// 之前只有「浏览」工具才响应，而默认是「选择文本」，用户点了没反应。
			const ann = t.closest('.pa-ann') as HTMLElement | null;
			if (ann?.dataset.id) {
				const a = this.host.getAnnotations().find((x) => x.id === ann.dataset.id);
				if (a) {
					e.stopPropagation();
					this.openAnnotationCard(a, { clientX: e.clientX, clientY: e.clientY, fromEl: ann });
				}
			}
		});

		this.stageEl.addEventListener('contextmenu', (e) => {
			if (this.editMode) return;
			const pageEl = (e.target as HTMLElement).closest('.pa-page') as HTMLElement | null;
			if (!pageEl) return;
			const pr = pageEl.getBoundingClientRect();
			const hit = this.hitTest(Number(pageEl.dataset.page) - 1, (e.clientX - pr.left) / pr.width, (e.clientY - pr.top) / pr.height);
			if (hit) {
				e.preventDefault();
				e.stopPropagation();
				this.openAnnotationCard(hit, { clientX: e.clientX, clientY: e.clientY });
			}
		});

		this.stageEl.addEventListener(
			'wheel',
			(e) => {
				if (!e.ctrlKey && !e.metaKey) return;
				e.preventDefault();
				this.setZoom(this.zoom - Math.sign(e.deltaY) * 0.08);
			},
			{ passive: false }
		);

		document.addEventListener('keydown', (e) => {
			if (this.destroyed) return;
			// 撤销：批注与 PDF 编辑对象共用一套栈
			const mod = e.ctrlKey || e.metaKey;
			if (mod && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
				const tag = (document.activeElement as HTMLElement)?.tagName;
				if (tag === 'INPUT' || tag === 'TEXTAREA' || (document.activeElement as HTMLElement)?.isContentEditable) return;
				e.preventDefault();
				e.stopPropagation();
				this.undo();
				return;
			}
			if (!this.editMode) return;
			if (e.key === 'Delete' || e.key === 'Backspace') {
				const tag = (document.activeElement as HTMLElement)?.tagName;
				if (tag === 'INPUT' || tag === 'TEXTAREA' || (document.activeElement as HTMLElement)?.isContentEditable) return;
				if (this.selectedEditId) {
					e.preventDefault();
					this.deleteEditObj(this.selectedEditId);
				}
			}
		});

		window.addEventListener('resize', this.onResize);

		// 诊断探针（F10 开关）：真实环境里"点不动/选不中"时用来抓证据
		document.addEventListener(
			'pointerdown',
			(e) => {
				if (!(window as any).__PA_DIAG__) return;
				const t = e.target as HTMLElement;
				const chain: string[] = [];
				let el: HTMLElement | null = t;
				while (el && chain.length < 9) {
					chain.push(el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ')[0] : ''));
					el = el.parentElement;
				}
				const cs = t ? getComputedStyle(t) : null;
				const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
				this.host.log?.(
					`[diag] down screen=${e.screenX},${e.screenY} client=${Math.round(e.clientX)},${Math.round(e.clientY)} ` +
						`win=${(window as any).screenX},${(window as any).screenY} dpr=${window.devicePixelRatio} ` +
						`vp=${window.innerWidth}x${window.innerHeight} outer=${window.outerWidth}x${window.outerHeight} ` +
						`under=${under?.tagName}.${String(under?.className ?? '').split(' ')[0]} pe=${cs?.pointerEvents} us=${cs?.userSelect}`
				);
			},
			true
		);
		document.addEventListener('mouseup', () => {
			if (!(window as any).__PA_DIAG__) return;
			const s = window.getSelection();
			this.host.log?.(`[diag] up ranges=${s?.rangeCount ?? -1} collapsed=${s?.isCollapsed} text=${(s?.toString() ?? '').slice(0, 24)}`);
		});
		document.addEventListener('keydown', (e) => {
			if (e.key !== 'F10') return;
			const on = !(window as any).__PA_DIAG__;
			(window as any).__PA_DIAG__ = on;
			this.host.log?.(`[diag] probe ${on ? 'ON' : 'OFF'} tool=${this.tool} edit=${this.editMode}`);
			this.host.toast?.(`诊断探针已${on ? '开启' : '关闭'}`);
		});
	}

	private onResize = () => {
		if (this.destroyed) return;
		this.layout(true);
	};

	private updateCurrentPage() {
		const probe = this.stageEl.scrollTop + 80;
		let page = 1;
		for (const box of this.pages) {
			if (box.el.offsetTop <= probe) page = box.index + 1;
			else break;
		}
		if (page !== this.currentPage) {
			this.currentPage = page;
			this.host.onPageChange?.(page);
		}
		this.syncHud();
	}

	/* ---------------- 选区 -> 批注 ---------------- */

	private handleSelection() {
		if (this.editMode) return;
		if (this.tool === 'select' || this.tool === 'eraser' || this.tool === 'box' || this.tool === 'pen' || this.tool === 'note' || this.tool === 'stamp') return;
		const sel = window.getSelection();
		if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
		const range = sel.getRangeAt(0);
		if (!this.stageEl.contains(range.commonAncestorContainer)) return;
		const startNode = range.startContainer;
		const startEl = (startNode.nodeType === 3 ? startNode.parentElement : (startNode as HTMLElement)) as HTMLElement | null;
		const pageEl = startEl?.closest('.pa-page') as HTMLElement | null;
		if (!pageEl) return;
		const pr = pageEl.getBoundingClientRect();
		const raw: NormRect[] = [];
		for (const r of Array.from(range.getClientRects())) {
			if (r.width < 1 || r.height < 1) continue;
			const x0 = Math.max(r.left, pr.left);
			const y0 = Math.max(r.top, pr.top);
			const x1 = Math.min(r.right, pr.right);
			const y1 = Math.min(r.bottom, pr.bottom);
			if (x1 - x0 < 1 || y1 - y0 < 1) continue;
			raw.push({ x: (x0 - pr.left) / pr.width, y: (y0 - pr.top) / pr.height, w: (x1 - x0) / pr.width, h: (y1 - y0) / pr.height });
		}
		if (!raw.length) return;
		const rects = mergeLineRects(raw);
		const text = sel.toString().replace(/\s+/g, ' ').trim();
		const last = rects[rects.length - 1];

		// 翻译工具：选中即翻译，不生成批注
		if (this.tool === 'translate') {
			sel.removeAllRanges();
			void this.openTranslate(text);
			return;
		}
		// 选择文本工具：保留原生选区（用户能看见选中范围），只浮出小工具条
		if (this.tool === 'textselect') {
			this.showSelectionBar(text, pageEl, pr, rects);
			return;
		}

		const type: AnnoType = this.tool === 'underline' || this.tool === 'strikeout' || this.tool === 'squiggly' ? this.tool : 'highlight';
		const anno: PDFAnnotation = {
			id: uid(),
			type,
			page: Number(pageEl.dataset.page),
			color: this.colorKey,
			rects,
			text,
			note: '',
			author: this.userName(),
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		this.host.addAnnotation(anno);
		sel.removeAllRanges();
		this.renderAnnotations(anno.page - 1);
		this.renderMargins();
		this.openAnnotationCard(anno, {
			clientX: pr.left + (last.x + last.w / 2) * pr.width,
			clientY: pr.top + (last.y + last.h) * pr.height,
		});
	}

	/* ---------------- 选择文本：浮动小工具条 ---------------- */

	private makeAnno(type: AnnoType, page: number, text: string, rects: NormRect[]): PDFAnnotation {
		const a: PDFAnnotation = {
			id: uid(),
			type,
			page,
			color: this.colorKey,
			rects,
			text,
			note: '',
			author: this.userName(),
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		// 有笔画粗细概念的批注记下线宽，写进 PDF 时按它绘制（与屏幕上一致）
		if (type === 'underline' || type === 'strikeout' || type === 'squiggly' || type === 'box' || type === 'pen') {
			a.strokeWidth = this.strokeWidth;
		}
		return a;
	}

	private showSelectionBar(text: string, pageEl: HTMLElement, pr: DOMRect, rects: NormRect[]) {
		this.root.querySelector('.pa-selbar')?.remove();
		if (!text || !rects.length) return;
		const pageNo = Number(pageEl.dataset.page);
		const first = rects[0];
		const bar = this.root.createDiv({ cls: 'pa-selbar' });
		const mk = (icon: string, label: string, fn: () => void) => {
			const b = bar.createDiv({ cls: 'pa-selbar-btn' });
			this.setIconEl(b.createSpan({ cls: 'pa-selbar-ico' }), icon);
			b.createSpan({ text: label });
			b.addEventListener('click', (ev) => {
				ev.stopPropagation();
				fn();
			});
		};
		mk('copy', '复制', () => {
			this.host.copyText(text, '已复制选中文字');
			window.getSelection()?.removeAllRanges();
			bar.remove();
		});
		mk('highlighter', '高亮', () => {
			const anno = this.makeAnno('highlight', pageNo, text, rects.map((r) => ({ ...r })));
			this.host.addAnnotation(anno);
			window.getSelection()?.removeAllRanges();
			this.renderAnnotations(pageNo - 1);
			this.renderMargins();
			bar.remove();
			this.openAnnotationCard(anno, {
				clientX: pr.left + (first.x + first.w / 2) * pr.width,
				clientY: pr.top + (first.y + first.h) * pr.height,
			});
		});
		mk('languages', '翻译', () => {
			bar.remove();
			void this.openTranslate(text);
		});
		mk('sticky-note', '批注', () => {
			bar.remove();
			window.getSelection()?.removeAllRanges();
			const anno = this.makeAnno('note', pageNo, text, [{ ...first }]);
			this.host.addAnnotation(anno);
			this.renderAnnotations(pageNo - 1);
			this.renderMargins();
			this.openAnnotationCard(anno, {
				clientX: pr.left + (first.x + first.w / 2) * pr.width,
				clientY: pr.top + (first.y + first.h) * pr.height,
			});
		});

		// 定位：贴着选区首行上方，并夹在视口内，避免出现过窄的残影条
		const rootRect = this.root.getBoundingClientRect();
		const barW = 250;
		let left = pr.left - rootRect.left + (first.x + first.w / 2) * pr.width - barW / 2;
		left = Math.max(8, Math.min(left, rootRect.width - barW - 8));
		let top = pr.top - rootRect.top + first.y * pr.height - 46;
		if (top < 6) top = pr.top - rootRect.top + (first.y + first.h) * pr.height + 10;
		bar.style.left = `${Math.round(left)}px`;
		bar.style.top = `${Math.round(Math.max(6, top))}px`;

		const away = (ev: Event) => {
			if (bar.contains(ev.target as Node)) return;
			bar.remove();
			document.removeEventListener('pointerdown', away, true);
		};
		window.setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
	}

	/* ---------------- 翻译面板 ---------------- */

	async openTranslate(text: string) {
		this.root.querySelector('.pa-tr')?.remove();
		const target = this.host.getTranslateTarget?.() ?? 'zh-CN';
		const panel = this.root.createDiv({ cls: 'pa-tr' });

		const head = panel.createDiv({ cls: 'pa-tr-head' });
		head.createSpan({ cls: 'pa-tr-title', text: `翻译 · ${target}` });
		const close = head.createDiv({ cls: 'pa-popup-close' });
		this.setIconEl(close, 'x');
		close.addEventListener('click', () => panel.remove());

		const src = panel.createDiv({ cls: 'pa-tr-src' });
		src.setText(text.length > 700 ? text.slice(0, 700) + '…' : text);

		const out = panel.createDiv({ cls: 'pa-tr-out' });
		out.setText('翻译中…');
		if (!this.host.translate) {
			out.setText('当前宿主不支持翻译');
		} else {
			try {
				const res = await this.host.translate(text);
				out.setText(res ?? '翻译失败：请检查网络，或在设置里更换翻译引擎');
			} catch (e: any) {
				out.setText('翻译失败：' + (e?.message ?? e));
			}
		}

		const acts = panel.createDiv({ cls: 'pa-tr-acts' });
		const btn = (label: string, fn: () => void) => {
			const b = acts.createEl('button', { cls: 'pa-btn', text: label });
			b.addEventListener('click', fn);
		};
		btn('复制原文', () => this.host.copyText(text, '已复制原文'));
		btn('复制译文', () => this.host.copyText(out.getText(), '已复制译文'));
		btn('插入笔记', () => this.host.insertIntoNote?.(`> ${text}\n\n${out.getText()}\n`));

		const rect = this.root.getBoundingClientRect();
		panel.style.left = `${Math.round(Math.max(12, rect.width / 2 - 210))}px`;
		panel.style.top = '72px';
	}

	/* ---------------- 绘制（批注） ---------------- */

	private bindPageDraw(box: PageBox) {
		box.captureEl.addEventListener('pointerdown', (e: PointerEvent) => {
			if (e.button !== 0) return;
			if (this.editMode) {
				this.onEditPlace(e, box);
				return;
			}
			if (this.tool === 'stamp') {
				const pr = box.el.getBoundingClientRect();
				const nx = (e.clientX - pr.left) / pr.width;
				const ny = (e.clientY - pr.top) / pr.height;
				const def = STAMPS.find((s) => s.key === this.stampKey) ?? STAMPS[1];
				const anno: PDFAnnotation = {
					id: uid(),
					type: 'stamp',
					page: box.index + 1,
					color: this.colorKey,
					rects: [{ x: clamp(nx - 0.06, 0, 0.85), y: clamp(ny - 0.022, 0, 0.94), w: 0.12, h: 0.046 }],
					text: def.label,
					note: '',
					author: this.userName(),
					stampKey: def.key,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				};
				this.host.addAnnotation(anno);
				this.renderAnnotations(box.index);
				this.renderMargins();
				this.openAnnotationCard(anno, { clientX: e.clientX, clientY: e.clientY });
				return;
			}
			if (this.tool !== 'box' && this.tool !== 'pen' && this.tool !== 'note') return;
			e.preventDefault();
			e.stopPropagation();
			const pr = box.el.getBoundingClientRect();
			const pt = (ev: PointerEvent) => ({
				x: clamp((ev.clientX - pr.left) / pr.width, 0, 1),
				y: clamp((ev.clientY - pr.top) / pr.height, 0, 1),
			});
			const start = pt(e);

			if (this.tool === 'note') {
				const anno: PDFAnnotation = {
					id: uid(),
					type: 'note',
					page: box.index + 1,
					color: this.colorKey,
					rects: [{ x: start.x, y: start.y, w: 0.018, h: 0.022 }],
					text: '',
					note: '',
					author: this.userName(),
					createdAt: Date.now(),
					updatedAt: Date.now(),
				};
				this.host.addAnnotation(anno);
				this.renderAnnotations(box.index);
				this.renderMargins();
				const rr = this.root.getBoundingClientRect();
				this.openNoteCard(anno, { x: e.clientX - rr.left + 22, y: e.clientY - rr.top - 8 });
				return;
			}

			let preview: HTMLElement | null = null;
			let svg: SVGSVGElement | null = null;
			let pathEl: SVGPathElement | null = null;
			const points: number[][] = [[start.x, start.y]];

			if (this.tool === 'box') {
				preview = box.liveLayer.createDiv({ cls: 'pa-live-box' });
				preview.style.setProperty('--ink', paletteOf(this.colorKey).ink);
			} else {
				svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
				svg.setAttribute('class', 'pa-live-pen');
				svg.setAttribute('viewBox', '0 0 1000 1000');
				svg.setAttribute('preserveAspectRatio', 'none');
				pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
				pathEl.setAttribute('fill', 'none');
				pathEl.setAttribute('stroke', paletteOf(this.colorKey).ink);
				pathEl.setAttribute('stroke-width', '2.6');
				pathEl.setAttribute('stroke-linecap', 'round');
				pathEl.setAttribute('vector-effect', 'non-scaling-stroke');
				svg.appendChild(pathEl);
				box.liveLayer.appendChild(svg);
			}
			box.liveLayer.addClass('is-active');

			const onMove = (ev: PointerEvent) => {
				const p = pt(ev);
				if (this.tool === 'box' && preview) {
					preview.style.left = `${Math.min(start.x, p.x) * 100}%`;
					preview.style.top = `${Math.min(start.y, p.y) * 100}%`;
					preview.style.width = `${Math.abs(p.x - start.x) * 100}%`;
					preview.style.height = `${Math.abs(p.y - start.y) * 100}%`;
				} else if (pathEl) {
					points.push([p.x, p.y]);
					pathEl.setAttribute('d', 'M ' + points.map((q) => `${q[0] * 1000} ${q[1] * 1000}`).join(' L '));
				}
			};
			const onUp = (ev: PointerEvent) => {
				window.removeEventListener('pointermove', onMove);
				window.removeEventListener('pointerup', onUp);
				box.liveLayer.removeClass('is-active');
				preview?.remove();
				svg?.remove();
				const p = pt(ev);
				if (this.tool === 'box') {
					const r: NormRect = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
					if (r.w < 0.01 || r.h < 0.01) return;
					const anno: PDFAnnotation = {
						id: uid(),
						type: 'box',
						page: box.index + 1,
						color: this.colorKey,
						rects: [r],
						text: '',
						note: '',
						author: this.userName(),
						thumb: this.makeThumb(box, r),
						createdAt: Date.now(),
						updatedAt: Date.now(),
					};
					this.host.addAnnotation(anno);
					this.renderAnnotations(box.index);
					this.renderMargins();
					this.openAnnotationCard(anno, { clientX: ev.clientX, clientY: ev.clientY });
				} else {
					if (points.length < 4) return;
					const anno: PDFAnnotation = {
						id: uid(),
						type: 'pen',
						page: box.index + 1,
						color: this.colorKey,
						rects: [{ x: Math.min(...points.map((q) => q[0])), y: Math.min(...points.map((q) => q[1])), w: 0.01, h: 0.01 }],
						text: '',
						note: '',
						author: this.userName(),
						points,
						strokeWidth: this.strokeWidth,
						createdAt: Date.now(),
						updatedAt: Date.now(),
					};
					this.host.addAnnotation(anno);
					this.renderAnnotations(box.index);
					this.renderMargins();
				}
			};
			window.addEventListener('pointermove', onMove);
			window.addEventListener('pointerup', onUp);
		});
	}

	private makeThumb(box: PageBox, r: NormRect): string | undefined {
		const cv = box.canvas;
		if (!cv || !cv.width) return undefined;
		try {
			const sw = r.w * cv.width;
			const sh = r.h * cv.height;
			const k = Math.min(260 / sw, 150 / sh, 1);
			const c2 = document.createElement('canvas');
			c2.width = Math.max(24, Math.round(sw * k));
			c2.height = Math.max(18, Math.round(sh * k));
			const ctx = c2.getContext('2d');
			if (!ctx) return undefined;
			ctx.drawImage(cv, r.x * cv.width, r.y * cv.height, sw, sh, 0, 0, c2.width, c2.height);
			return c2.toDataURL('image/jpeg', 0.68);
		} catch (e) {
			return undefined;
		}
	}

	/* ---------------- 批注渲染 ---------------- */

	private renderAllAnnotations() {
		for (const box of this.pages) this.renderAnnotations(box.index);
	}

	private renderAnnotations(pageIndex: number) {
		const box = this.pages[pageIndex];
		if (!box) return;
		box.annLayer.innerHTML = '';
		for (const a of this.host.getAnnotations().filter((x) => x.page === pageIndex + 1)) {
			box.annLayer.appendChild(this.buildAnnoEl(a));
		}
	}

	private buildAnnoEl(a: PDFAnnotation): HTMLElement {
		const p = paletteOf(a.color);
		const wrap = document.createElement('div');
		wrap.className = `pa-ann pa-ann-${a.type}`;
		wrap.dataset.id = a.id;
		// 侧车文件里的老批注可能没有 note 字段，这里统一兜底，避免整页渲染崩掉
		const hasNote = !!(a.note ?? '').trim();
		if (hasNote) wrap.addClass('has-note');

		if (a.type === 'highlight' || a.type === 'underline' || a.type === 'strikeout') {
			for (const r of a.rects) wrap.appendChild(this.rectPart(a, r, p));
		} else if (a.type === 'squiggly') {
			for (const r of a.rects) {
				const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
				svg.setAttribute('class', 'pa-ann-part pa-ann-squiggly');
				svg.setAttribute('preserveAspectRatio', 'none');
				svg.setAttribute('viewBox', '0 0 100 100');
				svg.style.left = `${r.x * 100}%`;
				svg.style.top = `${r.y * 100}%`;
				svg.style.width = `${r.w * 100}%`;
				svg.style.height = `${r.h * 100}%`;
				const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
				let d = 'M 0 88';
				const steps = Math.min(90, Math.max(12, Math.round(r.w * 90)));
				for (let i = 1; i <= steps; i++) d += ` L ${(i * 100) / steps} ${i % 2 === 0 ? 88 : 93}`;
				path.setAttribute('d', d);
				path.setAttribute('fill', 'none');
				path.setAttribute('stroke', p.ink);
				path.setAttribute('stroke-width', '1.5');
				path.setAttribute('vector-effect', 'non-scaling-stroke');
				svg.appendChild(path);
				wrap.appendChild(svg);
			}
		} else if (a.type === 'box') {
			const r = a.rects[0];
			if (!r) return wrap;
			const d = document.createElement('div');
			d.className = 'pa-ann-part pa-ann-box';
			d.style.left = `${r.x * 100}%`;
			d.style.top = `${r.y * 100}%`;
			d.style.width = `${r.w * 100}%`;
			d.style.height = `${r.h * 100}%`;
			d.style.borderColor = p.ink;
			wrap.appendChild(d);
		} else if (a.type === 'pen') {
			const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			svg.setAttribute('class', 'pa-ann-part pa-ann-pen');
			svg.setAttribute('viewBox', '0 0 1000 1000');
			svg.setAttribute('preserveAspectRatio', 'none');
			const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			path.setAttribute('d', 'M ' + (a.points ?? []).map((q) => `${q[0] * 1000} ${q[1] * 1000}`).join(' L '));
			path.setAttribute('fill', 'none');
			path.setAttribute('stroke', p.ink);
			path.setAttribute('stroke-width', String(a.strokeWidth ?? this.strokeWidth));
			path.setAttribute('stroke-linecap', 'round');
			path.setAttribute('stroke-linejoin', 'round');
			path.setAttribute('vector-effect', 'non-scaling-stroke');
			svg.appendChild(path);
			wrap.appendChild(svg);
		} else if (a.type === 'note') {
			const r = a.rects[0] ?? { x: 0.5, y: 0.5, w: 0.02, h: 0.02 };
			const pin = document.createElement('div');
			pin.className = 'pa-ann-part pa-ann-pin';
			pin.dataset.id = a.id;
			// 便签图标固定在页面上，大小与缩放无关
			pin.style.left = `${r.x * 100}%`;
			pin.style.top = `${r.y * 100}%`;
			pin.style.setProperty('--ink', p.ink);
			pin.style.setProperty('--fill', p.fill);
			pin.setAttribute('title', a.note ? a.note.slice(0, 60) : '便签');
			for (let i = 0; i < 3; i++) pin.createDiv({ cls: 'pa-pin-line' });
			wrap.appendChild(pin);
		} else if (a.type === 'stamp') {
			const r = a.rects[0];
			if (!r) return wrap;
			const def = STAMPS.find((s) => s.key === a.stampKey) ?? STAMPS[1];
			const st = document.createElement('div');
			st.className = 'pa-ann-part pa-ann-stamp';
			st.style.left = `${r.x * 100}%`;
			st.style.top = `${r.y * 100}%`;
			st.style.width = `${r.w * 100}%`;
			st.style.height = `${r.h * 100}%`;
			st.style.borderColor = def.ink;
			st.style.color = def.ink;
			st.setText(def.label);
			wrap.appendChild(st);
		}
		return wrap;
	}

	private rectPart(a: PDFAnnotation, r: NormRect, p: ReturnType<typeof paletteOf>): HTMLElement {
		const d = document.createElement('div');
		d.className = 'pa-ann-part';
		d.style.left = `${r.x * 100}%`;
		d.style.top = `${r.y * 100}%`;
		d.style.width = `${r.w * 100}%`;
		d.style.height = `${r.h * 100}%`;
		if (a.type === 'highlight') {
			d.style.background = p.fill;
			d.style.opacity = '0.5';
			d.style.mixBlendMode = 'multiply';
		} else if (a.type === 'underline') {
			// 线宽跟随工具的线宽设置，屏幕与落字一致
			d.style.borderBottom = `${Math.max(1, a.strokeWidth ?? 2)}px solid ${p.ink}`;
		} else {
			d.style.setProperty('--ink', p.ink);
			d.style.setProperty('--ink-w', `${Math.max(1, a.strokeWidth ?? 1.6)}px`);
			d.addClass('pa-strike');
		}
		return d;
	}

	private hitTest(pageIndex: number, nx: number, ny: number): PDFAnnotation | null {
		const list = this.host.getAnnotations().filter((a) => a.page === pageIndex + 1);
		for (let i = list.length - 1; i >= 0; i--) {
			const a = list[i];
			if (a.type === 'pen' && a.points?.length) {
				if (a.points.some((q) => Math.abs(q[0] - nx) < 0.02 && Math.abs(q[1] - ny) < 0.02)) return a;
			}
			if (a.rects.some((r) => nx >= r.x - 0.006 && nx <= r.x + r.w + 0.006 && ny >= r.y - 0.006 && ny <= r.y + r.h + 0.006)) return a;
		}
		return null;
	}

	private flash(id: string) {
		const el = this.stageEl.querySelector(`.pa-ann[data-id="${id}"]`) as HTMLElement | null;
		if (!el) return;
		el.addClass('is-flash');
		window.setTimeout(() => el.removeClass('is-flash'), 1400);
	}

	/* ---------------- 页边卡片 ---------------- */

	renderMargins() {
		this.connectorSvg.innerHTML = '';
		this.marginLayer.innerHTML = '';
		this.marginSlots = [];
		if (this.displayMode === 'sidebar' || this.editMode || !this.pages.length) return;
		const annos = [...this.host.getAnnotations()].sort(
			(a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0)
		);
		if (!annos.length) {
			this.docEl.style.paddingLeft = '0px';
			this.docEl.style.paddingRight = '0px';
			this.appliedGutters = { left: 0, right: 0 };
			return;
		}
		const gutters = this.gutterWidth();
		this.docEl.style.paddingLeft = `${gutters.left}px`;
		this.docEl.style.paddingRight = `${gutters.right}px`;

		// 页边留白一变，正文可用宽度就变了：必须重排一次，否则页面会溢出视口
		if (this.appliedGutters.left !== gutters.left || this.appliedGutters.right !== gutters.right) {
			this.appliedGutters = { left: gutters.left, right: gutters.right };
			this.layout(false);
			return;
		}

		const cardW = this.cardWidth();
		const docW = this.docEl.scrollWidth;
		const docH = this.docEl.scrollHeight;
		this.connectorSvg.setAttribute('viewBox', `0 0 ${docW} ${docH}`);
		this.connectorSvg.style.width = `${docW}px`;
		this.connectorSvg.style.height = `${docH}px`;

		type Slot = { anno: PDFAnnotation; card: HTMLElement; top: number; h: number };
		const buckets: Record<'left' | 'right', Slot[]> = { left: [], right: [] };
		const lastBottom: Record<'left' | 'right', number> = { left: -9999, right: -9999 };

		// 卡片一律贴在右侧、紧靠页面（只留 CARD_GAP 引线通道）：
		// 两侧留白会把正文压小，卡片飘到窗口外沿也会浪费横向空间（用户反馈）。

		for (const a of annos) {
			const box = this.pages[a.page - 1];
			if (!box) continue;
			const r = a.rects[0] ?? { x: 0.5, y: 0.5, w: 0, h: 0 };
			const pageLeft = box.el.offsetLeft;
			const pageTop = box.el.offsetTop;
			const pageW = box.el.offsetWidth;
			const pageH = box.el.offsetHeight;

			const anchorTop = pageTop + (r.y + r.h / 2) * pageH - 26;
			const side: 'right' = 'right';

			const card = this.buildCard(a, cardW);
			card.style.left = `${Math.round(pageLeft + pageW + CARD_GAP)}px`;
			card.style.top = '0px';
			card.style.visibility = 'hidden';
			this.marginLayer.appendChild(card);

			const h = card.offsetHeight;
			const top = Math.max(anchorTop, lastBottom[side] + 10);
			card.style.top = `${Math.round(top)}px`;
			card.style.visibility = 'visible';
			lastBottom[side] = top + h;

			const slot: Slot = { anno: a, card, top, h };
			buckets[side].push(slot);
			this.marginSlots.push({ anno: a, card, top, h, pageRight: pageLeft + pageW, cardW });
			this.drawConnector(slot, side);
		}

		this.marginLayer.style.height = `${docH}px`;
		// 首屏就把卡片钉进可见区：放大后页面变宽时尤其关键
		this.repinMarginCards();
		// 不再显示栏宽拖拽竖线（用户反馈那条蓝色竖线碍眼）。
		// 右栏宽度改在插件设置面板的「右侧批注栏宽度」滑块里调整。
	}

	private buildCard(a: PDFAnnotation, width: number): HTMLElement {
		const p = paletteOf(a.color);
		const card = document.createElement('div');
		card.className = 'pa-card';
		card.dataset.id = a.id;
		card.style.width = `${width}px`;
		card.style.setProperty('--ink', p.ink);
		card.style.setProperty('--fill', p.fill);

		const head = card.createDiv({ cls: 'pa-card-head' });
		head.createSpan({ cls: 'pa-card-page', text: `p.${a.page}` });
		head.createSpan({ cls: 'pa-card-dot' });
		head.createSpan({ cls: 'pa-card-type', text: TYPE_LABEL[a.type] });

		const actions = head.createDiv({ cls: 'pa-card-actions' });
		const mkBtn = (icon: string, title: string, fn: () => void) => {
			const b = actions.createDiv({ cls: 'pa-card-btn' });
			b.setAttribute('aria-label', title);
			this.setIconEl(b, icon);
			b.addEventListener('click', (ev) => {
				ev.stopPropagation();
				fn();
			});
		};
		mkBtn('pencil', '编辑批注', () => {
			const live = this.host.getAnnotations().find((x) => x.id === a.id) ?? a;
			this.openAnnotationCard(live, { fromEl: card });
		});
		mkBtn('copy', '复制原文 + 批注', () => this.host.copyText(markdownFor(a), '已复制原文 + 批注'));
		mkBtn('trash-2', '删除批注', () => {
			this.host.removeAnnotation(a.id);
			this.refresh();
			this.closePopup();
		});

		if (a.thumb) {
			const t = card.createDiv({ cls: 'pa-card-thumb' });
			const img = t.createEl('img');
			img.src = a.thumb;
			img.addEventListener('click', (ev) => {
				ev.stopPropagation();
				const pop = this.root.createDiv({ cls: 'pa-lightbox' });
				const big = pop.createEl('img');
				big.src = a.thumb!;
				pop.addEventListener('click', () => pop.remove());
			});
		}

		if (a.text) {
			const q = card.createDiv({ cls: 'pa-card-quote' });
			q.setText(a.text);
			q.style.borderLeftColor = p.ink;
		}
		if (a.note) {
			card.createDiv({ cls: 'pa-card-note' }).setText(a.note);
		} else if (!a.text) {
			card.createDiv({ cls: 'pa-card-empty', text: '（点击添加批注）' });
		}

		card.addEventListener('click', (ev) => {
			if ((ev.target as HTMLElement).closest('.pa-card-btn')) return;
			const live = this.host.getAnnotations().find((x) => x.id === a.id) ?? a;
			this.openAnnotationCard(live, { fromEl: card });
		});
		return card;
	}

	private drawConnector(item: { anno: PDFAnnotation; card: HTMLElement }, side: 'left' | 'right') {
		const a = item.anno;
		const box = this.pages[a.page - 1];
		if (!box) return;
		const rects = a.rects.length ? a.rects : [{ x: 0.5, y: 0.5, w: 0, h: 0 }];
		// 取最靠近卡片一侧的那一行/块作为锚点，引线才不会横穿正文
		const r =
			side === 'right'
				? rects.reduce((m, x) => (x.x + x.w > m.x + m.w ? x : m), rects[0])
				: rects.reduce((m, x) => (x.x < m.x ? x : m), rects[0]);

		const pageLeft = box.el.offsetLeft;
		const pageTop = box.el.offsetTop;
		const pageW = box.el.offsetWidth;
		const pageH = box.el.offsetHeight;

		// 起点落在正文里（高亮边缘），不是页边——这是「引线太短」的根因
		const ax = side === 'right' ? pageLeft + (r.x + r.w) * pageW + 3 : pageLeft + r.x * pageW - 3;
		const ay = pageTop + (r.y + r.h / 2) * pageH;

		const cardLeft = parseFloat(item.card.style.left) || 0;
		const cardTop = parseFloat(item.card.style.top) || 0;
		const cardW = item.card.offsetWidth;
		const cx = side === 'right' ? cardLeft - 6 : cardLeft + cardW + 6;
		const cy = cardTop + 18;

		const p = paletteOf(a.color);
		const dir = side === 'right' ? 1 : -1;
		// 卡片现在紧贴页面，引线通道只有十几像素：控制点也必须跟着收短，
		// 否则曲线会甩出页面外（间距大时才允许长控制柄）
		const dx = clamp(Math.abs(cx - ax) * 0.55, 6, 46);

		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', `M ${ax} ${ay} C ${ax + dir * dx} ${ay}, ${cx - dir * dx} ${cy}, ${cx} ${cy}`);
		path.setAttribute('fill', 'none');
		path.setAttribute('stroke', p.ink);
		path.setAttribute('stroke-width', '1.25');
		path.setAttribute('stroke-dasharray', '7 5');
		path.setAttribute('stroke-linecap', 'round');
		path.setAttribute('opacity', '0.6');
		this.connectorSvg.appendChild(path);

		// 正文端锚点
		const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
		dot.setAttribute('cx', String(ax));
		dot.setAttribute('cy', String(ay));
		dot.setAttribute('r', '3');
		dot.setAttribute('fill', p.ink);
		dot.setAttribute('opacity', '0.85');
		this.connectorSvg.appendChild(dot);

		// 卡片端小圆点
		const dot2 = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
		dot2.setAttribute('cx', String(cx));
		dot2.setAttribute('cy', String(cy));
		dot2.setAttribute('r', '2.2');
		dot2.setAttribute('fill', p.ink);
		dot2.setAttribute('opacity', '0.55');
		this.connectorSvg.appendChild(dot2);
	}

	/* ---------------- 批注弹窗 ---------------- */

	private clearAutoSave() {
		if (this.saveTimer) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = 0;
		}
	}

	openPopup(anno: PDFAnnotation, anchor: { clientX?: number; clientY?: number; fromEl?: HTMLElement } | null) {
		this.closePopupSilent();
		this.activePopupAnno = anno;
		const pop = this.root.createDiv({ cls: 'pa-popup' });
		this.popupEl = pop;

		const head = pop.createDiv({ cls: 'pa-popup-head' });
		head.createSpan({ cls: 'pa-popup-title', text: `批注 · p.${anno.page}` });
		const close = head.createDiv({ cls: 'pa-popup-close' });
		this.setIconEl(close, 'x');
		close.addEventListener('click', () => this.closePopup());

		// 与便签一致：显示批注者昵称与时间（同一个人不必每次重填）
		const meta = pop.createDiv({ cls: 'pa-popup-meta' });
		meta.createSpan({ cls: 'pa-popup-who', text: anno.author || this.userName() });
		meta.createSpan({ cls: 'pa-popup-when', text: this.fmtTime(anno.createdAt) });

		const types = pop.createDiv({ cls: 'pa-popup-types' });
		const onlyText = ['highlight', 'underline', 'strikeout', 'squiggly'].includes(anno.type);
		if (onlyText) {
			const defs: { k: AnnoType; label: string }[] = [
				{ k: 'highlight', label: '高亮' },
				{ k: 'underline', label: '下划线' },
				{ k: 'strikeout', label: '删除线' },
				{ k: 'squiggly', label: '波浪线' },
			];
			for (const td of defs) {
				const b = types.createEl('button', { cls: 'pa-type-btn', text: td.label });
				b.toggleClass('is-active', anno.type === td.k);
				b.addEventListener('click', () => {
					anno.type = td.k;
					anno.updatedAt = Date.now();
					this.host.updateAnnotation(anno);
					types.querySelectorAll('.pa-type-btn').forEach((el) => el.removeClass('is-active'));
					b.addClass('is-active');
					this.refresh();
				});
			}
		} else {
			types.createSpan({ cls: 'pa-type-static', text: TYPE_LABEL[anno.type] + (anno.text ? ` · ${anno.text}` : '') });
		}

		const colors = pop.createDiv({ cls: 'pa-popup-colors' });
		for (const p of PALETTE) {
			const dot = colors.createDiv({ cls: 'pa-swatch' });
			dot.style.setProperty('--c', p.fill);
			dot.dataset.color = p.key;
			dot.toggleClass('is-active', p.key === anno.color);
			dot.setAttribute('aria-label', p.label);
			dot.addEventListener('click', () => {
				anno.color = p.key;
				anno.updatedAt = Date.now();
				this.host.updateAnnotation(anno);
				colors.querySelectorAll('.pa-swatch').forEach((el) => el.removeClass('is-active'));
				dot.addClass('is-active');
				this.refresh();
			});
		}

		const ta = pop.createEl('textarea', { cls: 'pa-popup-input' });
		ta.placeholder = '输入批注（自动保存）';
		ta.value = anno.note ?? '';
		ta.addEventListener('input', () => {
			anno.note = ta.value;
			anno.updatedAt = Date.now();
			this.clearAutoSave();
			this.saveTimer = window.setTimeout(() => {
				this.host.updateAnnotation(anno);
				this.refresh();
			}, 400);
		});
		ta.addEventListener('keydown', (e) => {
			if (e.key === 'Escape') this.closePopup();
			if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
				this.host.updateAnnotation(anno);
				this.refresh();
				this.closePopup();
			}
		});

		const foot = pop.createDiv({ cls: 'pa-popup-foot' });
		const copyBtn = foot.createEl('button', { cls: 'pa-btn pa-btn-primary', text: '读取原文 + 批注' });
		copyBtn.addEventListener('click', () => {
			anno.note = ta.value;
			this.host.updateAnnotation(anno);
			this.host.copyText(markdownFor(anno), '已复制：原文 + 批注');
		});
		const noteBtn = foot.createEl('button', { cls: 'pa-btn', text: '写入笔记' });
		noteBtn.setAttribute('aria-label', '把「原文 + 批注」插入到当前 Markdown 笔记光标处');
		noteBtn.addEventListener('click', () => {
			anno.note = ta.value;
			this.host.updateAnnotation(anno);
			this.host.insertIntoNote?.(markdownFor(anno));
			this.refresh();
		});
		const delBtn = foot.createEl('button', { cls: 'pa-btn pa-btn-danger', text: '删除批注' });
		delBtn.addEventListener('click', () => {
			this.host.removeAnnotation(anno.id);
			this.refresh();
			this.closePopup();
		});

		window.requestAnimationFrame(() => {
			const rr = this.root.getBoundingClientRect();
			let left: number;
			let top: number;
			if (anchor?.fromEl) {
				const ar = anchor.fromEl.getBoundingClientRect();
				left = ar.right - rr.left + 8;
				top = ar.top - rr.top;
				if (left + pop.offsetWidth > rr.width - 8) left = ar.left - rr.left - pop.offsetWidth - 8;
			} else {
				left = (anchor?.clientX ?? rr.left + 40) - rr.left - 130;
				top = (anchor?.clientY ?? rr.top + 80) - rr.top + 12;
			}
			left = clamp(left, 8, Math.max(8, rr.width - pop.offsetWidth - 8));
			top = clamp(top, 8, Math.max(8, rr.height - pop.offsetHeight - 8));
			pop.style.left = `${left}px`;
			pop.style.top = `${top}px`;
			pop.addClass('is-visible');
			ta.focus();
			ta.setSelectionRange(ta.value.length, ta.value.length);
		});

		const outside = (ev: MouseEvent) => {
			if (!this.popupEl || this.popupEl.contains(ev.target as Node)) return;
			if ((ev.target as HTMLElement).closest('.pa-toolbar, .pa-card, .pa-stamp-pop')) return;
			this.closePopup();
		};
		window.setTimeout(() => document.addEventListener('mousedown', outside, true), 60);
		(pop as any)._outside = outside;
	}

	private closePopupSilent() {
		const pop = this.popupEl;
		if (!pop) return;
		const outside = (pop as any)._outside;
		if (outside) document.removeEventListener('mousedown', outside, true);
		pop.remove();
		this.popupEl = null;
	}

	closePopup() {
		if (this.activePopupAnno) {
			this.host.updateAnnotation(this.activePopupAnno);
			this.activePopupAnno = null;
		}
		this.closePopupSilent();
		this.refresh();
	}

	/* ================================================================== *
	 * 编辑模式
	 * ================================================================== */

	setEditMode(on: boolean) {
		if (this.editMode === on) return;
		this.editMode = on;
		this.root.toggleClass('pa-editmode', on);
		this.stageEl.toggleClass('pa-editmode', on);
		this.closePopup();
		if (on) {
			this.selectedEditId = null;
			this.editTool = 'select';
			this.layout(true);
		} else {
			this.editObjs = [];
			this.undoStack = [];
			this.editTool = 'select';
			this.selectedEditId = null;
			this.layout(true);
		}
		this.host.onEditModeChange?.(on);
	}

	setEditTool(t: EditTool) {
		this.editTool = t;
		this.root.dataset.editTool = t;
		this.root.querySelectorAll('.pa-editbar [data-etool]').forEach((el) => {
			(el as HTMLElement).toggleClass('is-active', (el as HTMLElement).dataset.etool === t);
		});
		this.syncEditCursor();
		if (t !== 'select') this.selectEditObj(null);
	}

	private syncEditCursor() {
		this.stageEl.dataset.editTool = this.editTool;
	}

	/** 记录一次「可撤销点」。批注与编辑对象一起快照，撤销时同步回滚。 */
	pushUndo() {
		this.undoStack.push({
			objs: JSON.parse(JSON.stringify(this.editObjs)),
			annos: JSON.parse(JSON.stringify(this.host.getAnnotations())),
		});
		if (this.undoStack.length > 60) this.undoStack.shift();
		this.syncUndoBtn();
	}

	undo() {
		const prev = this.undoStack.pop();
		if (!prev) {
			this.host.toast('没有可撤销的操作了');
			return;
		}
		this.editObjs = prev.objs;
		this.selectedEditId = null;
		this.host.replaceAnnotations?.(prev.annos);
		this.closePopup();
		this.closeNoteCard();
		this.renderEditObjects();
		this.renderAllAnnotations();
		this.renderMargins();
		this.host.refreshSidebar?.();
		this.syncUndoBtn();
		this.host.toast('已撤销');
	}

	canUndo() {
		return this.undoStack.length > 0;
	}

	private syncUndoBtn() {
		const btn = this.toolbarEl?.querySelector('.pa-undo-btn') as HTMLElement | null;
		if (btn) btn.toggleClass('is-disabled', this.undoStack.length === 0);
	}

	closeNoteCard() {
		this.noteCardEl?.remove();
		this.noteCardEl = null;
	}

	setPendingImage(dataUrl: string) {
		this.pendingImage = dataUrl;
		this.setEditTool('image');
		this.host.toast('在页面上点击以放置图片');
	}

	getEditObjects(): EditObj[] {
		return this.editObjs;
	}

	hasEditObjects() {
		return this.editObjs.length > 0;
	}

	clearEditObjects() {
		this.pushUndo();
		this.editObjs = [];
		this.selectedEditId = null;
		this.renderEditObjects();
	}

	deleteEditObj(id: string) {
		this.pushUndo();
		this.editObjs = this.editObjs.filter((o) => o.id !== id);
		if (this.selectedEditId === id) this.selectedEditId = null;
		this.renderEditObjects();
	}

	selectEditObj(id: string | null) {
		this.selectedEditId = id;
		this.root.querySelectorAll('.pa-eobj').forEach((el) => {
			(el as HTMLElement).toggleClass('is-selected', (el as HTMLElement).dataset.id === id);
		});
	}

	private renderEditObjects(onlyPage?: number) {
		const pages = onlyPage === undefined ? this.pages : [this.pages[onlyPage]].filter(Boolean);
		for (const box of pages) {
			box.editLayer.innerHTML = '';
			if (!this.editMode) continue;
			for (const obj of this.editObjs.filter((o) => o.page === box.index + 1)) {
				box.editLayer.appendChild(this.buildEditEl(obj, box));
			}
		}
	}

	private buildEditEl(obj: EditObj, box: PageBox): HTMLElement {
		const el = document.createElement('div');
		el.className = `pa-eobj pa-eobj-${obj.type}`;
		el.dataset.id = obj.id;
		el.style.left = `${obj.rect.x * 100}%`;
		el.style.top = `${obj.rect.y * 100}%`;
		el.style.width = `${obj.rect.w * 100}%`;
		el.style.height = `${obj.rect.h * 100}%`;
		if (this.selectedEditId === obj.id) el.addClass('is-selected');

		if (obj.type === 'retouch') {
			// 覆盖式改字：预览必须和最终落字完全一致 —— 单行、同字号、同基线、不折行。
			// 之前用 flex 居中的普通 div，字号/基线都和写入端对不上，看起来「很蠢」。
			el.style.background = obj.bg ?? '#ffffff';
			el.style.border = '1px dashed rgba(120,120,120,.75)';
			el.style.overflow = 'visible';
			const t = document.createElement('div');
			t.className = 'pa-eobj-text pa-eobj-retouch';
			const hPx = Math.max(4, obj.rect.h * (box.el.clientHeight || 900));
			const sizePx = Math.max(4, (obj.fontSize ?? 11) * this.scale);
			t.style.fontSize = `${sizePx}px`;
			t.style.color = obj.color ?? '#111111';
			t.style.fontFamily = '"SimHei","Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif';
			t.style.whiteSpace = 'pre';
			t.style.lineHeight = '1';
			t.style.overflow = 'visible';
			t.style.pointerEvents = 'none';
			const basePx = Math.max(0, (hPx - sizePx) * 0.5) + sizePx * 0.16;
			t.style.left = `${Math.max(0.6, obj.rect.w * (box.el.clientWidth || 700) * 0.012)}px`;
			t.style.bottom = `${Math.max(0, basePx - sizePx * 0.2)}px`;
			t.setText(obj.text ?? '');
			el.appendChild(t);
			el.addEventListener('dblclick', (ev) => {
				ev.stopPropagation();
				this.openRetouchPanel({
					page: obj.page,
					rect: obj.rect,
					text: obj.text ?? '',
					fontSize: obj.fontSize ?? 11,
					bg: obj.bg ?? '#ffffff',
					objId: obj.id,
				});
			});
		} else if (obj.type === 'text') {			const t = document.createElement('div');
			t.className = 'pa-eobj-text';
			t.style.fontSize = `${Math.max(6, (obj.fontSize ?? 12) * this.scale)}px`;
			t.style.color = obj.color ?? '#111111';
			t.setText(obj.text ?? '');
			t.contentEditable = 'false';
			t.addEventListener('dblclick', (ev) => {
				ev.stopPropagation();
				t.contentEditable = 'true';
				t.focus();
				document.execCommand?.('selectAll', false);
			});
			t.addEventListener('blur', () => {
				t.contentEditable = 'false';
				obj.text = t.innerText;
			});
			t.addEventListener('input', () => {
				obj.text = t.innerText;
			});
			el.appendChild(t);
		} else if (obj.type === 'image' && obj.image) {
			const img = document.createElement('img');
			img.src = obj.image;
			el.appendChild(img);
		} else if (obj.type === 'rect' || obj.type === 'whiteout') {
			el.style.background = obj.type === 'whiteout' ? obj.color ?? '#ffffff' : hexA(obj.color ?? '#1971c2', 0.18);
			el.style.border = obj.type === 'whiteout' ? '1px dashed rgba(255,255,255,.9)' : `1.4px solid ${obj.color ?? '#1971c2'}`;
		} else if (obj.type === 'ellipse') {
			el.style.border = `1.4px solid ${obj.color ?? '#1971c2'}`;
			el.style.background = hexA(obj.color ?? '#1971c2', 0.14);
			el.style.borderRadius = '50%';
		} else if (obj.type === 'line' || obj.type === 'arrow') {
			const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			svg.setAttribute('viewBox', '0 0 100 100');
			svg.setAttribute('preserveAspectRatio', 'none');
			svg.setAttribute('class', 'pa-eobj-svg');
			const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
			line.setAttribute('x1', '0');
			line.setAttribute('y1', '0');
			line.setAttribute('x2', '100');
			line.setAttribute('y2', '100');
			line.setAttribute('stroke', obj.color ?? '#e03131');
			line.setAttribute('stroke-width', String(obj.strokeWidth ?? 1.6));
			line.setAttribute('vector-effect', 'non-scaling-stroke');
			svg.appendChild(line);
			el.appendChild(svg);
		} else if (obj.type === 'ink') {
			const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			svg.setAttribute('viewBox', '0 0 1000 1000');
			svg.setAttribute('preserveAspectRatio', 'none');
			svg.setAttribute('class', 'pa-eobj-svg');
			const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			path.setAttribute('d', 'M ' + (obj.points ?? []).map((q) => `${q[0] * 1000} ${q[1] * 1000}`).join(' L '));
			path.setAttribute('fill', 'none');
			path.setAttribute('stroke', obj.color ?? '#111111');
			path.setAttribute('stroke-width', String(obj.strokeWidth ?? 1.8));
			path.setAttribute('stroke-linecap', 'round');
			path.setAttribute('vector-effect', 'non-scaling-stroke');
			svg.appendChild(path);
			el.appendChild(svg);
		}

		const del = document.createElement('div');
		del.className = 'pa-eobj-del';
		del.setText('×');
		del.addEventListener('pointerdown', (ev) => {
			ev.stopPropagation();
			ev.preventDefault();
			this.deleteEditObj(obj.id);
		});
		el.appendChild(del);

		const handle = document.createElement('div');
		handle.className = 'pa-eobj-handle';
		el.appendChild(handle);

		el.addEventListener('pointerdown', (ev) => this.onEditDrag(ev, obj, box, handle));
		return el;
	}

	private onEditDrag(ev: PointerEvent, obj: EditObj, box: PageBox, handle: HTMLElement) {
		if (ev.button !== 0) return;
		ev.stopPropagation();
		ev.preventDefault();
		this.selectEditObj(obj.id);
		const resize = (ev.target as HTMLElement) === handle;
		const startX = ev.clientX;
		const startY = ev.clientY;
		const w = box.el.offsetWidth;
		const h = box.el.offsetHeight;
		const orig = { ...obj.rect };
		this.pushUndo();
		let moved = false;
		const onMove = (e: PointerEvent) => {
			const dx = (e.clientX - startX) / w;
			const dy = (e.clientY - startY) / h;
			if (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001) moved = true;
			if (resize) {
				obj.rect.w = clamp(orig.w + dx, 0.01, 1 - obj.rect.x);
				obj.rect.h = clamp(orig.h + dy, 0.008, 1 - obj.rect.y);
			} else {
				obj.rect.x = clamp(orig.x + dx, 0, 1 - obj.rect.w);
				obj.rect.y = clamp(orig.y + dy, 0, 1 - obj.rect.h);
			}
			const el = box.editLayer.querySelector(`.pa-eobj[data-id="${obj.id}"]`) as HTMLElement | null;
			if (el) {
				el.style.left = `${obj.rect.x * 100}%`;
				el.style.top = `${obj.rect.y * 100}%`;
				el.style.width = `${obj.rect.w * 100}%`;
				el.style.height = `${obj.rect.h * 100}%`;
			}
		};
		const onUp = () => {
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			if (!moved) this.undoStack.pop();
		};
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
	}

	/** 编辑模式下在页面上的放置/绘制 */
	private onEditPlace(e: PointerEvent, box: PageBox) {
		const pr = box.el.getBoundingClientRect();
		const pt = (ev: PointerEvent) => ({
			x: clamp((ev.clientX - pr.left) / pr.width, 0, 1),
			y: clamp((ev.clientY - pr.top) / pr.height, 0, 1),
		});
		const start = pt(e);
		const page = box.index + 1;
		const tool = this.editTool;

		if (tool === 'select') {
			this.selectEditObj(null);
			return;
		}
		e.preventDefault();

		if (tool === 'retouch') {
			const hit = this.pickTextAt(e, box);
			if (!hit) {
				this.host.toast('请点在要修改的文字上（命中文字层才能取样字号与位置）');
				return;
			}
			this.startRetouchInline({ page, ...hit });
			return;
		}

		if (tool === 'text') {
			this.pushUndo();
			const obj: EditObj = {
				id: uid(),
				page,
				type: 'text',
				rect: { x: start.x, y: start.y, w: 0.42, h: 0.032 },
				text: '在此输入文字',
				fontSize: Math.max(8, Math.round(0.032 * box.height1 * 0.6)),
				color: '#111111',
			};
			this.editObjs.push(obj);
			this.renderEditObjects(box.index);
			this.selectEditObj(obj.id);
			this.setEditTool('select');
			this.host.toast('双击文字可编辑内容；拖右下角调整大小');
			return;
		}

		if (tool === 'image') {
			if (!this.pendingImage) {
				this.host.toast('请先选择图片');
				return;
			}
			this.pushUndo();
			const obj: EditObj = {
				id: uid(),
				page,
				type: 'image',
				rect: { x: start.x, y: start.y, w: 0.3, h: 0.2 },
				image: this.pendingImage,
			};
			this.pendingImage = null;
			this.editObjs.push(obj);
			this.renderEditObjects(box.index);
			this.selectEditObj(obj.id);
			this.setEditTool('select');
			return;
		}

		if (tool === 'ink') {
			this.pushUndo();
			const points: number[][] = [[start.x, start.y]];
			const obj: EditObj = {
				id: uid(),
				page,
				type: 'ink',
				rect: { x: start.x, y: start.y, w: 0.01, h: 0.01 },
				points,
				color: this.colorKey === 'yellow' ? '#111111' : paletteOf(this.colorKey).ink,
				strokeWidth: 1.8,
			};
			this.editObjs.push(obj);
			this.renderEditObjects(box.index);
			const live = box.liveLayer.createDiv({ cls: 'pa-live-box is-ink' });
			live.style.setProperty('--ink', obj.color!);
			box.liveLayer.addClass('is-active');
			const onMove = (ev: PointerEvent) => {
				const p = pt(ev);
				points.push([p.x, p.y]);
				live.style.left = `${Math.min(...points.map((q) => q[0])) * 100}%`;
				live.style.top = `${Math.min(...points.map((q) => q[1])) * 100}%`;
				live.style.width = `${(Math.max(...points.map((q) => q[0])) - Math.min(...points.map((q) => q[0]))) * 100}%`;
				live.style.height = `${(Math.max(...points.map((q) => q[1])) - Math.min(...points.map((q) => q[1]))) * 100}%`;
			};
			const onUp = () => {
				window.removeEventListener('pointermove', onMove);
				window.removeEventListener('pointerup', onUp);
				live.remove();
				box.liveLayer.removeClass('is-active');
				if (points.length < 3) {
					this.editObjs = this.editObjs.filter((o) => o.id !== obj.id);
				} else {
					obj.rect = {
						x: Math.min(...points.map((q) => q[0])),
						y: Math.min(...points.map((q) => q[1])),
						w: Math.max(0.01, Math.max(...points.map((q) => q[0])) - Math.min(...points.map((q) => q[0]))),
						h: Math.max(0.008, Math.max(...points.map((q) => q[1])) - Math.min(...points.map((q) => q[1]))),
					};
				}
				this.renderEditObjects(box.index);
				this.selectEditObj(obj.id);
			};
			window.addEventListener('pointermove', onMove);
			window.addEventListener('pointerup', onUp);
			return;
		}

		// 拖拽类：rect / ellipse / line / arrow / whiteout
		this.pushUndo();
		const preview = box.liveLayer.createDiv({ cls: 'pa-live-box' });
		preview.style.setProperty('--ink', paletteOf(this.colorKey).ink);
		box.liveLayer.addClass('is-active');
		const onMove = (ev: PointerEvent) => {
			const p = pt(ev);
			preview.style.left = `${Math.min(start.x, p.x) * 100}%`;
			preview.style.top = `${Math.min(start.y, p.y) * 100}%`;
			preview.style.width = `${Math.abs(p.x - start.x) * 100}%`;
			preview.style.height = `${Math.abs(p.y - start.y) * 100}%`;
		};
		const onUp = (ev: PointerEvent) => {
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			preview.remove();
			box.liveLayer.removeClass('is-active');
			const p = pt(ev);
			const r: NormRect = {
				x: Math.min(start.x, p.x),
				y: Math.min(start.y, p.y),
				w: Math.abs(p.x - start.x),
				h: Math.abs(p.y - start.y),
			};
			if (r.w < 0.01 || r.h < 0.008) {
				this.undoStack.pop();
				return;
			}
			const obj: EditObj = {
				id: uid(),
				page,
				type: tool as EditObjType,
				rect: r,
				color: tool === 'whiteout' ? '#ffffff' : paletteOf(this.colorKey).ink,
				strokeWidth: this.strokeWidth,
			};
			this.editObjs.push(obj);
			this.renderEditObjects(box.index);
			this.selectEditObj(obj.id);
		};
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
	}

	/* ---------------- 坐标转换 / 缩略图 ---------------- */

	/** 归一化显示坐标 -> PDF 用户空间（处理页面旋转） */
	convertPoint: PointConv = async (page0: number, nx: number, ny: number, rotationDeg: number): Promise<PointInfo> => {
		const page = await this.pdfDoc.getPage(page0 + 1);
		const deg = ((Math.round(rotationDeg || 0) % 360) + 360) % 360;
		const vp = page.getViewport({ scale: 1, rotation: deg });
		const [x, y] = vp.convertToPdfPoint(nx * vp.width, ny * vp.height);
		return { x, y, vw: vp.width, vh: vp.height };
	};

	pageThumb(page0: number): string | undefined {
		const box = this.pages[page0];
		if (!box?.canvas) return undefined;
		try {
			const src = box.canvas;
			const k = 120 / src.width;
			const c2 = document.createElement('canvas');
			c2.width = 120;
			c2.height = Math.max(1, Math.round(src.height * k));
			c2.getContext('2d')!.drawImage(src, 0, 0, c2.width, c2.height);
			return c2.toDataURL('image/jpeg', 0.6);
		} catch (e) {
			return undefined;
		}
	}

	private showErrorToast(msg: string) {
		this.host.toast(msg);
	}
}

export const TYPE_LABEL: Record<AnnoType, string> = {
	highlight: '高亮',
	underline: '下划线',
	strikeout: '删除线',
	squiggly: '波浪线',
	box: '区域',
	pen: '手绘',
	note: '便签',
	stamp: '图章',
};

export function markdownFor(a: PDFAnnotation, fileLink?: string): string {
	const quote = a.text ? a.text.split(/\n+/).map((l) => `> ${l}`).join('\n') : '';
	const head = fileLink ? `${fileLink} · p.${a.page}` : `p.${a.page}`;
	const parts = [`**${head}**`];
	if (quote) parts.push(quote);
	if (a.note) parts.push(a.note);
	return parts.join('\n\n');
}

function hexA(hex: string, alpha: number): string {
	const h = hex.replace('#', '');
	const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
	return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

const ICON_FALLBACK: Record<string, string> = {
	highlighter: '✎',
	underline: 'U',
	strikethrough: 'S',
	waves: '≈',
	'square-dashed': '▢',
	pencil: '✐',
	'sticky-note': '🗒',
	stamp: '✓',
	'mouse-pointer-2': '➤',
	eraser: '⌫',
	'panel-right': '▥',
	list: '☰',
	'columns-2': '▥',
	'list-tree': '☷',
	'file-down': '⤓',
	'chevron-up': '⌃',
	'chevron-down': '⌄',
	minus: '−',
	plus: '+',
	'move-horizontal': '↔',
	x: '×',
	copy: '⧉',
	'trash-2': '🗑',
	'arrow-left-right': '⇄',
};
