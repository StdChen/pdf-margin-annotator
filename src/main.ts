import { FileSystemAdapter, MarkdownView, Notice, Plugin, TFile, WorkspaceLeaf, requestUrl } from 'obsidian';
import { AnnotationHub } from './hub';
import { PDFAnnotatorView, VIEW_TYPE_PDF_ANNOTATOR } from './view';
import { PDFAnnotatorSidebarView, VIEW_TYPE_SIDEBAR } from './sidebar';
import { DEFAULT_SETTINGS, PdfAnnotatorSettings, PdfAnnotatorSettingTab } from './settings';

const FONT_CANDIDATES = [
	'C:/Windows/Fonts/simhei.ttf',
	'C:/Windows/Fonts/Deng.ttf',
	'C:/Windows/Fonts/simkai.ttf',
	'C:/Windows/Fonts/msyh.ttc',
	'/System/Library/Fonts/Supplemental/Songti.ttc',
	'/usr/share/fonts/truetype/arphic/uming.ttc',
	'/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
];

export default class PdfAnnotatorPlugin extends Plugin {
	settings: PdfAnnotatorSettings;
	hub: AnnotationHub;
	lastMarkdownView: MarkdownView | null = null;
	activePdfView: PDFAnnotatorView | null = null;

	private fontPath: string | null | undefined = undefined;
	private assets = new Map<string, Uint8Array | null>();

	async onload() {
		this.log(`=== onload v${this.manifest.version} ===`);
		await this.loadSettings();
		this.hub = new AnnotationHub(this.app);

		this.registerView(VIEW_TYPE_PDF_ANNOTATOR, (leaf) => new PDFAnnotatorView(leaf, this));
		this.registerView(VIEW_TYPE_SIDEBAR, (leaf) => new PDFAnnotatorSidebarView(leaf, this));

		if (this.settings.takeoverPdf) {
			try {
				this.registerExtensions(['pdf'], VIEW_TYPE_PDF_ANNOTATOR);
			} catch (e) {
				console.warn('[PDF Annotator] 注册 .pdf 打开方式失败', e);
			}
			this.installPdfOverride();
		}

		this.addRibbonIcon('highlighter', '打开 PDF 批注面板', () => void this.activateSidebar());

		// 文件列表右键：以批注模式打开
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu: any, file: any) => {
				if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'pdf') return;
				menu.addItem((item: any) =>
					item
						.setTitle('以批注模式打开')
						.setIcon('highlighter')
						.onClick(() => {
							void this.app.workspace.getLeaf('tab').setViewState({
								type: VIEW_TYPE_PDF_ANNOTATOR,
								state: { file: file.path },
								active: true,
							});
						})
				);
			})
		);

		this.addCommand({
			id: 'open-in-annotator',
			name: '以批注模式打开当前 PDF',
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension.toLowerCase() !== 'pdf') return false;
				if (!checking) {
					void this.app.workspace.getLeaf('tab').setViewState({
						type: VIEW_TYPE_PDF_ANNOTATOR,
						state: { file: file.path },
						active: true,
					});
				}
				return true;
			},
		});

		this.addCommand({
			id: 'toggle-annotation-sidebar',
			name: '打开批注侧栏',
			callback: () => void this.activateSidebar(),
		});

		this.addCommand({
			id: 'export-annotations',
			name: '导出当前 PDF 的批注为笔记',
			callback: () => {
				if (this.activePdfView) void this.activePdfView.exportNotes();
				else new Notice('请先在一个 PDF 视图中');
			},
		});

		this.addCommand({
			id: 'toggle-edit-mode',
			name: '切换 PDF 编辑模式',
			checkCallback: (checking) => {
				const v = this.activePdfView;
				if (!v?.engine) return false;
				if (!checking) {
					if (v.engine.editMode) v.exitEditMode();
					else v.enterEditMode();
				}
				return true;
			},
		});

		this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => this.handleActiveLeaf(leaf)));

		// Obsidian 内置 PDF 视图会抢占 .pdf 扩展名，registerExtensions 未必生效，
		// 因此在文件打开后做一次确定性替换：只要叶子落在原生 pdf 视图上，就换成批注视图。
		this.registerEvent(
			this.app.workspace.on('file-open', (file) => {
				if (!this.settings.takeoverPdf || !file || file.extension.toLowerCase() !== 'pdf') return;
				window.setTimeout(() => this.hijackNativePdf(this.app.workspace.getMostRecentLeaf?.() ?? this.app.workspace.activeLeaf), 30);
			})
		);
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				if (!this.settings.takeoverPdf) return;
				if (leaf?.view?.getViewType?.() === 'pdf') {
					window.setTimeout(() => this.hijackNativePdf(leaf), 30);
				}
			})
		);

		// 工作区恢复（布局加载/切分屏）后原生 pdf 叶子可能重新出现，补一次扫描
		let layoutTimer = 0;
		this.registerEvent(
			this.app.workspace.on('layout-change', () => {
				if (!this.settings.takeoverPdf) return;
				if (layoutTimer) window.clearTimeout(layoutTimer);
				layoutTimer = window.setTimeout(() => {
					this.installPdfOverride();
					this.sweepPdfLeaves();
				}, 500);
			})
		);

		this.addSettingTab(new PdfAnnotatorSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			this.handleActiveLeaf(this.app.workspace.activeLeaf);
			this.installPdfOverride();
			this.sweepPdfLeaves();
			window.setTimeout(() => this.sweepPdfLeaves(), 1200);
			this.log('layout ready, sweep done');
			// 不再弹「插件已就绪」提示：打开 Obsidian 时不应被通知打扰。
		});
	}

	/**
	 * 让 .pdf 稳定落到批注视图。
	 * Obsidian 内置 PDF 视图会在启动/布局恢复时重新占用 pdf 扩展名，
	 * registerExtensions 可能被覆盖，这里对视图注册表做一层幂等的显式改写。
	 */
	installPdfOverride() {
		if (!this.settings.takeoverPdf) return;
		try {
			const vr: any = (this.app as any).viewRegistry;
			if (!vr) return;

			const setMap = (obj: any) => {
				if (!obj || typeof obj !== 'object') return;
				if ('pdf' in obj || Object.getPrototypeOf(obj) === Object.prototype || Object.getPrototypeOf(obj) === null) {
					try {
						obj.pdf = VIEW_TYPE_PDF_ANNOTATOR;
					} catch (e) {
						/* 只读则忽略 */
					}
				}
			};
			setMap(vr.typeByExtension);
			setMap(vr.extensions);

			if (typeof vr.getTypeByExtension === 'function') {
				if (!vr.__paPatched) {
					const orig = vr.getTypeByExtension.bind(vr);
					vr.__paPatched = true;
					vr.getTypeByExtension = (ext: string, ...rest: any[]) => {
						const key = String(ext ?? '').replace(/^\./, '').toLowerCase();
						if (this.settings.takeoverPdf && key === 'pdf') return VIEW_TYPE_PDF_ANNOTATOR;
						return orig(ext, ...rest);
					};
					this.log('patched viewRegistry.getTypeByExtension');
				}
			} else {
				this.log('viewRegistry.getTypeByExtension 不存在，跳过补丁');
			}
		} catch (e: any) {
			this.log('installPdfOverride failed: ' + (e?.message ?? e));
		}
	}

	onunload() {
		/* 保留视图，便于重新加载插件后继续使用 */
	}

	/** 把 Obsidian 原生 PDF 视图替换为批注视图 */
	hijackNativePdf(leaf: WorkspaceLeaf | null) {
		if (!leaf || leaf.view?.getViewType?.() !== 'pdf') return;
		const view: any = leaf.view;
		const file: TFile | undefined = view?.file ?? this.app.workspace.getActiveFile() ?? undefined;
		if (!file || file.extension.toLowerCase() !== 'pdf') return;
		this.log(`hijack native pdf -> ${file.path}`);
		void leaf.setViewState({ type: VIEW_TYPE_PDF_ANNOTATOR, state: { file: file.path } });
	}

	/** 工作区里所有原生 PDF 叶子都换成批注视图 */
	sweepPdfLeaves() {
		if (!this.settings.takeoverPdf) return;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view?.getViewType?.() === 'pdf') this.hijackNativePdf(leaf);
		});
	}

	/** 诊断日志：写入插件目录 debug.log，便于在没有 DevTools 的情况下定位问题 */
	log(line: string) {
		try {
			const fs = require('fs');
			const nodePath = require('path');
			const dir = this.pluginDir();
			if (!dir) return;
			const p = nodePath.join(dir, 'debug.log');
			const stamp = new Date().toISOString().slice(11, 19);
			fs.appendFileSync(p, `[${stamp}] ${line}\n`);
		} catch (e) {
			/* ignore */
		}
	}

	private handleActiveLeaf(leaf: WorkspaceLeaf | null) {
		const view = leaf?.view;
		if (view instanceof MarkdownView) this.lastMarkdownView = view;
		if (view instanceof PDFAnnotatorView) {
			this.activePdfView = view;
			if (view.file) this.notifySidebar(view.file, view);
			if (this.settings.autoOpenSidebar && this.settings.displayMode !== 'margin') void this.activateSidebar();
		}
	}

	rememberPdfView(view: PDFAnnotatorView) {
		this.activePdfView = view;
		if (view.file) this.notifySidebar(view.file, view);
	}

	private notifySidebar(file: TFile, view: PDFAnnotatorView) {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_SIDEBAR)) {
			const sv = leaf.view;
			if (sv instanceof PDFAnnotatorSidebarView) sv.setPdf(file, view);
		}
	}

	refreshSidebar(path: string) {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_SIDEBAR)) {
			const sv = leaf.view;
			if (sv instanceof PDFAnnotatorSidebarView) sv.refreshIf(path);
		}
	}

	async activateSidebar() {
		const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_SIDEBAR);
		if (existing.length) {
			const leaf = existing[0];
			this.app.workspace.revealLeaf(leaf);
			if (this.activePdfView?.file) {
				const sv = leaf.view;
				if (sv instanceof PDFAnnotatorSidebarView) sv.setPdf(this.activePdfView.file, this.activePdfView);
			}
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: VIEW_TYPE_SIDEBAR, active: true });
		this.app.workspace.revealLeaf(leaf);
		if (this.activePdfView?.file) {
			const sv = leaf.view;
			if (sv instanceof PDFAnnotatorSidebarView) sv.setPdf(this.activePdfView.file, this.activePdfView);
		}
	}

	/* ---------------- 资源 ---------------- */

	pluginDir(): string {
		const adapter = this.app.vault.adapter;
		const dir = this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`;
		if (adapter instanceof FileSystemAdapter) {
			return `${adapter.getBasePath()}/${dir}`;
		}
		return '';
	}

	async readAsset(rel: string): Promise<Uint8Array | null> {
		if (this.assets.has(rel)) return this.assets.get(rel)!;
		let out: Uint8Array | null = null;
		try {
			const fs = require('fs');
			const nodePath = require('path');
			const dir = this.pluginDir();
			if (dir) {
				const p = nodePath.join(dir, 'assets', rel);
				if (fs.existsSync(p)) out = new Uint8Array(fs.readFileSync(p));
			}
		} catch (e) {
			console.warn('[PDF Annotator] 读取资源失败', rel, e);
		}
		this.assets.set(rel, out);
		return out;
	}

	private detectFont(): string | null {
		if (this.fontPath !== undefined) return this.fontPath;
		const list = [this.settings.cjkFontPath, ...FONT_CANDIDATES].filter(Boolean) as string[];
		const fs = require('fs');
		for (const p of list) {
			try {
				if (fs.existsSync(p)) {
					this.fontPath = p;
					return p;
				}
			} catch (e) {
				/* ignore */
			}
		}
		this.fontPath = null;
		return null;
	}

	async getFontBytes(): Promise<Uint8Array | null> {
		const p = this.detectFont();
		if (!p) return null;
		try {
			const fs = require('fs');
			return new Uint8Array(fs.readFileSync(p));
		} catch (e) {
			console.warn('[PDF Annotator] 读取字体失败', p, e);
			return null;
		}
	}

	async describeFont(): Promise<string | null> {
		const p = this.detectFont();
		if (p) new Notice(`将使用字体：${p}`);
		else new Notice('未找到可用中文字体，请在设置里手动指定 .ttf 路径');
		return p;
	}

	/* ---------------- 设置 ---------------- */

	/**
	 * 翻译：默认走 Google 免费端点（桌面端用 requestUrl 绕过 CORS），
	 * 失败可切到 MyMemory 或自定义接口。
	 */
	async translate(text: string): Promise<string | null> {
		const q = (text ?? '').trim();
		if (!q) return null;
		const s = this.settings;
		const tl = s.translateTarget || 'zh-CN';
		try {
			if (s.translateEngine === 'custom' && s.translateCustomUrl) {
				const url = s.translateCustomUrl
					.replace(/\{q\}/g, encodeURIComponent(q))
					.replace(/\{tl\}/g, encodeURIComponent(tl));
				const r = await requestUrl({ url, method: 'GET', throw: false });
				if (r.status >= 400) return null;
				const raw = (r.text ?? '').trim();
				try {
					const j = JSON.parse(raw);
					if (typeof j === 'string') return j;
					return j.text ?? j.translation ?? j.translatedText ?? j.data ?? raw;
				} catch {
					return raw || null;
				}
			}
			if (s.translateEngine === 'mymemory') {
				const src = (s.translateSource || 'en').trim() || 'en';
				const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(q.slice(0, 480))}&langpair=${encodeURIComponent(src)}|${encodeURIComponent(tl)}`;
				const r = await requestUrl({ url, method: 'GET', throw: false });
				if (r.status >= 400) return null;
				const j = r.json;
				const t = j?.responseData?.translatedText;
				if (typeof t !== 'string') return null;
				if (/INVALID SOURCE LANGUAGE|MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(t)) return null;
				return t;
			}
			const sl = (s.translateSource || 'auto').trim() || 'auto';
			const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(q.slice(0, 4500))}`;
			const r = await requestUrl({ url, method: 'GET', throw: false });
			if (r.status >= 400) return null;
			const data = r.json;
			if (!Array.isArray(data?.[0])) return null;
			return data[0].map((seg: any[]) => seg?.[0] ?? '').join('');
		} catch (e: any) {
			this.log('translate failed: ' + (e?.message ?? e));
			return null;
		}
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}
