import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { TYPE_LABEL } from './engine';
import { PALETTE, PDFAnnotation, paletteOf } from './types';
import type PdfAnnotatorPlugin from './main';
import { PDFAnnotatorView } from './view';

export const VIEW_TYPE_SIDEBAR = 'pdf-annotator-sidebar';

type Filter = 'all' | 'noted' | 'highlight';

export class PDFAnnotatorSidebarView extends ItemView {
	plugin: PdfAnnotatorPlugin;
	private path: string | null = null;
	private title = 'PDF 批注';
	private meta = '';
	private query = '';
	private filter: Filter = 'all';
	private colorFilter = new Set<string>();
	private listEl: HTMLElement;
	private statsEl: HTMLElement;
	private titleEl: HTMLElement;
	private metaEl: HTMLElement;
	private searchEl: HTMLInputElement;
	private unsub: (() => void) | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: PdfAnnotatorPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType() {
		return VIEW_TYPE_SIDEBAR;
	}

	getDisplayText() {
		return 'PDF 批注';
	}

	getIcon() {
		return 'highlighter';
	}

	async onOpen() {
		const root = this.contentEl;
		root.addClass('pa-side');
		root.empty();

		const head = root.createDiv({ cls: 'pa-side-head' });
		this.titleEl = head.createDiv({ cls: 'pa-side-title', text: this.title });
		this.titleEl.addEventListener('click', () => {
			if (this.path) {
				const f = this.app.vault.getAbstractFileByPath(this.path);
				if (f instanceof TFile) void this.app.workspace.getLeaf('tab').openFile(f);
			}
		});
		this.metaEl = head.createDiv({ cls: 'pa-side-meta', text: this.meta });
		const actions = head.createDiv({ cls: 'pa-side-actions' });
		const exportBtn = actions.createDiv({ cls: 'pa-icon-btn' });
		setIcon(exportBtn, 'file-down');
		exportBtn.setAttribute('aria-label', '导出批注为笔记');
		exportBtn.addEventListener('click', () => {
			const v = this.plugin.activePdfView;
			if (v) void v.exportNotes();
			else new Notice('请先打开一个 PDF');
		});

		const searchWrap = root.createDiv({ cls: 'pa-side-search' });
		setIcon(searchWrap.createSpan({ cls: 'pa-search-ico' }), 'search');
		this.searchEl = searchWrap.createEl('input', { attr: { type: 'text', placeholder: '按原文或批注搜索…' } });
		this.searchEl.addEventListener('input', () => {
			this.query = this.searchEl.value.trim();
			this.renderList();
		});

		const tabs = root.createDiv({ cls: 'pa-side-tabs' });
		const tabDefs: { k: Filter; label: string }[] = [
			{ k: 'all', label: '全部' },
			{ k: 'noted', label: '有批注' },
			{ k: 'highlight', label: '仅高亮' },
		];
		for (const t of tabDefs) {
			const b = tabs.createEl('button', { cls: 'pa-tab', text: t.label });
			b.dataset.filter = t.k;
			b.toggleClass('is-active', t.k === this.filter);
			b.addEventListener('click', () => {
				this.filter = t.k;
				tabs.querySelectorAll('.pa-tab').forEach((el) => el.toggleClass('is-active', (el as HTMLElement).dataset.filter === t.k));
				this.renderList();
			});
		}

		const colors = root.createDiv({ cls: 'pa-side-colors' });
		for (const p of PALETTE) {
			const dot = colors.createDiv({ cls: 'pa-swatch pa-swatch-sm' });
			dot.dataset.color = p.key;
			dot.style.setProperty('--c', p.fill);
			dot.setAttribute('aria-label', `筛选 ${p.label}`);
			dot.addEventListener('click', () => {
				if (this.colorFilter.has(p.key)) this.colorFilter.delete(p.key);
				else this.colorFilter.add(p.key);
				dot.toggleClass('is-active', this.colorFilter.has(p.key));
				this.renderList();
			});
		}
		const clearBtn = colors.createDiv({ cls: 'pa-clear-filter', text: '清除' });
		clearBtn.addEventListener('click', () => {
			this.colorFilter.clear();
			colors.querySelectorAll('.pa-swatch').forEach((el) => el.removeClass('is-active'));
			this.renderList();
		});

		this.statsEl = root.createDiv({ cls: 'pa-side-stats', text: '' });
		this.listEl = root.createDiv({ cls: 'pa-side-list' });

		this.unsub = this.plugin.hub.onChange((p) => {
			if (p === this.path) this.render();
		});
		const active = this.plugin.activePdfView;
		if (active?.file) this.setPdf(active.file, active);
		else this.render();
	}

	async onClose() {
		this.unsub?.();
		this.unsub = null;
		this.contentEl.empty();
	}

	refreshIf(path: string) {
		if (path === this.path) this.render();
	}

	setPdf(file: TFile, view: PDFAnnotatorView | null) {
		this.path = file.path;
		this.title = file.basename;
		const pages = view?.engine?.getPageCount() ?? 0;
		this.meta = pages ? `${pages} 页` : '';
		this.render();
	}

	private render() {
		this.titleEl?.setText(this.title);
		const items = this.path ? this.plugin.hub.get(this.path) : [];
		this.metaEl?.setText(this.meta ? `${this.meta} · ${items.length} 条批注` : `${items.length} 条批注`);
		this.renderList();
	}

	private filtered(): PDFAnnotation[] {
		if (!this.path) return [];
		let list = [...this.plugin.hub.get(this.path)];
		if (this.filter === 'noted') list = list.filter((a) => a.note.trim());
		if (this.filter === 'highlight') list = list.filter((a) => a.type === 'highlight');
		if (this.colorFilter.size) list = list.filter((a) => this.colorFilter.has(a.color));
		const q = this.query.toLowerCase();
		if (q) list = list.filter((a) => `${a.text} ${a.note}`.toLowerCase().includes(q));
		return list.sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0));
	}

	private renderList() {
		if (!this.listEl) return;
		const all = this.path ? this.plugin.hub.get(this.path) : [];
		const list = this.filtered();
		this.statsEl?.setText(all.length ? `显示 ${list.length} / ${all.length} 条` : '');
		this.listEl.empty();

		if (!all.length) {
			const empty = this.listEl.createDiv({ cls: 'pa-side-empty' });
			empty.createDiv({ cls: 'pa-side-empty-title', text: '还没有批注' });
			empty.createDiv({
				cls: 'pa-side-empty-body',
				text: '在 PDF 里选中文字即可高亮并写批注；右侧卡片或此列表可随时回看。',
			});
			return;
		}
		if (!list.length) {
			this.listEl.createDiv({ cls: 'pa-side-empty', text: '没有匹配的批注' });
			return;
		}

		let lastPage = -1;
		for (const a of list) {
			if (a.page !== lastPage) {
				const count = list.filter((x) => x.page === a.page).length;
				const gh = this.listEl.createDiv({ cls: 'pa-group-head' });
				gh.createSpan({ text: `PAGE ${a.page}` });
				gh.createSpan({ cls: 'pa-group-count', text: `${count} 条` });
				lastPage = a.page;
			}
			this.listEl.appendChild(this.buildCard(a));
		}
	}

	private buildCard(a: PDFAnnotation): HTMLElement {
		const pal = paletteOf(a.color);
		const card = this.listEl.createDiv({ cls: 'pa-scard' });
		card.style.setProperty('--ink', pal.ink);
		card.style.setProperty('--fill', pal.fill);

		const head = card.createDiv({ cls: 'pa-scard-head' });
		const badge = head.createSpan({ cls: 'pa-badge', text: `p.${a.page}` });
		badge.addEventListener('click', (e) => {
			e.stopPropagation();
			this.jump(a.id);
		});
		head.createSpan({ cls: 'pa-scard-type', text: TYPE_LABEL[a.type] });

		const acts = head.createDiv({ cls: 'pa-scard-acts' });
		const mk = (icon: string, label: string, fn: () => void) => {
			const b = acts.createDiv({ cls: 'pa-icon-btn' });
			setIcon(b, icon);
			b.setAttribute('aria-label', label);
			b.addEventListener('click', (e) => {
				e.stopPropagation();
				fn();
			});
		};
		mk('pencil', '编辑', () => this.plugin.activePdfView?.engine?.editAnnotation(a.id));
		mk('copy', '复制原文 + 批注', () => {
			const md = `**p.${a.page}**\n\n${a.text ? a.text.split(/\n+/).map((l) => `> ${l}`).join('\n') + '\n\n' : ''}${a.note}`;
			void navigator.clipboard.writeText(md).then(() => new Notice('已复制原文 + 批注'));
		});
		mk('trash-2', '删除', () => {
			if (!this.path) return;
			this.plugin.activePdfView?.engine?.pushUndo();
			this.plugin.hub.remove(this.path, a.id);
			this.plugin.activePdfView?.engine?.refresh();
			this.render();
		});

		if (a.text) {
			const q = card.createDiv({ cls: 'pa-quote' });
			q.setText(a.text);
			q.style.borderLeftColor = pal.ink;
		}
		if (a.note) {
			// 必须用独立类名：pa-note 已被 UPDF 便签弹窗占用（position:absolute + 340px），
			// 复用会让侧栏每条批注正文都变成浮在列表上的黄色大卡片，互相叠加并溢出边界。
			card.createDiv({ cls: 'pa-scard-note' }).setText(a.note);
		}

		card.addEventListener('click', () => this.jump(a.id));
		return card;
	}

	private jump(id: string) {
		const v = this.plugin.activePdfView;
		if (!v?.engine) {
			new Notice('请先打开对应的 PDF');
			return;
		}
		v.engine.scrollToAnnotation(id);
	}
}
