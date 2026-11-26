import { App, PluginSettingTab, Setting } from 'obsidian';
import type PdfAnnotatorPlugin from './main';
import { DisplayMode } from './types';

export interface PdfAnnotatorSettings {
	displayMode: DisplayMode;
	takeoverPdf: boolean;
	autoOpenSidebar: boolean;
	editOnOpen: boolean;
	flattenOnSave: boolean;
	cjkFontPath: string;
	/** 批注者显示名（便签卡片用），留空则取系统用户名 */
	authorName: string;
	/** 工具栏吸附边：左右为竖排，上下为横排 */
	toolbarSide: 'left' | 'right' | 'top' | 'bottom';
	/** 竖排时距顶部像素 */
	toolbarTop: number;
	/** 横排时距左侧像素 */
	toolbarLeft: number;
	/** 翻译引擎 */
	translateEngine: 'google' | 'mymemory' | 'custom';
	/** 翻译源语言（auto 仅 Google 支持；MyMemory 需具体语言，如 en） */
	translateSource: string;
	/** 翻译目标语言 */
	translateTarget: string;
	/** 自定义翻译接口，用 {q} 与 {tl} 占位，需返回纯文本或 JSON 字符串 */
	translateCustomUrl: string;
	/** 工具按钮顺序（拖动排序后保存的工具 id 列表） */
	toolOrder: string[];
	/** 上次选的线宽（1/2/3/5/8），手绘与形状共用 */
	strokeWidth: number;
	/** 右侧批注栏宽度（可拖拽调整），单位 px */
	cardWidth: number;
}

export const DEFAULT_SETTINGS: PdfAnnotatorSettings = {
	displayMode: 'margin',
	takeoverPdf: true,
	autoOpenSidebar: false,
	editOnOpen: false,
	flattenOnSave: false,
	cjkFontPath: '',
	authorName: '',
	toolbarSide: 'left',
	toolbarTop: 96,
	toolbarLeft: 120,
	translateEngine: 'mymemory',
	translateSource: 'en',
	translateTarget: 'zh-CN',
	translateCustomUrl: '',
	toolOrder: [],
	strokeWidth: 2.4,
	cardWidth: 190,
};

export class PdfAnnotatorSettingTab extends PluginSettingTab {
	plugin: PdfAnnotatorPlugin;

	constructor(app: App, plugin: PdfAnnotatorPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl('h2', { text: 'PDF 批注 · 设置' });

		new Setting(containerEl)
			.setName('批注展示方式')
			.setDesc('页边卡片：批注以浮动卡片显示在页面两侧，并用虚线连回原文（参考图二）；侧栏列表：集中列表（参考图一）。')
			.addDropdown((d) =>
				d
					.addOption('margin', '页边卡片')
					.addOption('sidebar', '侧栏列表')
					.addOption('both', '页边卡片 + 侧栏')
					.setValue(this.plugin.settings.displayMode)
					.onChange(async (v) => {
						this.plugin.settings.displayMode = v as DisplayMode;
						await this.plugin.saveSettings();
						this.plugin.activePdfView?.engine?.refresh();
					})
			);

		new Setting(containerEl)
			.setName('右侧批注栏宽度')
			.setDesc('页边批注卡片的宽度，120–320px。视图里不显示拖拽竖线，宽度统一在此处调整；改动会记住。')
			.addSlider((s) =>
				s
					.setLimits(120, 320, 10)
					.setValue(this.plugin.settings.cardWidth)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.cardWidth = v;
						await this.plugin.saveSettings();
						this.plugin.activePdfView?.engine?.refresh();
					})
			);

		new Setting(containerEl)
			.setName('接管 .pdf 打开方式')
			.setDesc('开启后双击 PDF 会用本插件打开（可批注、可编辑）。关闭后需用命令「以批注模式打开当前 PDF」，重启 Obsidian 生效。')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.takeoverPdf).onChange(async (v) => {
					this.plugin.settings.takeoverPdf = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('打开 PDF 时自动显示批注侧栏')
			.setDesc('侧栏列表与页边卡片可同时使用。')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.autoOpenSidebar).onChange(async (v) => {
					this.plugin.settings.autoOpenSidebar = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('打开 PDF 即进入编辑模式')
			.setDesc('适合以「填表 / 改稿」为主的使用场景；默认关闭，需要时点顶部「编辑 PDF」。')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.editOnOpen).onChange(async (v) => {
					this.plugin.settings.editOnOpen = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('保存时默认把批注写入 PDF')
			.setDesc('开启后「保存」会把高亮与批注正文一起扁平化，方便发给别人。')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.flattenOnSave).onChange(async (v) => {
					this.plugin.settings.flattenOnSave = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('批注者姓名')
			.setDesc('显示在便签卡片上。设置一次即可全局生效；留空则自动取系统用户名。')
			.addText((t) =>
				t
					.setPlaceholder('例如：昭之')
					.setValue(this.plugin.settings.authorName)
					.onChange(async (v) => {
						this.plugin.settings.authorName = v.trim();
						await this.plugin.saveSettings();
						this.plugin.activePdfView?.engine?.refresh();
					})
			);

		new Setting(containerEl)
			.setName('中文字体文件（写入 PDF 文本框用）')
			.setDesc('留空则自动探测系统字体（Windows 优先 simhei.ttf）。需为 .ttf；.ttc 可能嵌入失败。')
			.addText((t) =>
				t
					.setPlaceholder('C:/Windows/Fonts/simhei.ttf')
					.setValue(this.plugin.settings.cjkFontPath)
					.onChange(async (v) => {
						this.plugin.settings.cjkFontPath = v.trim();
						await this.plugin.saveSettings();
					})
			)
			.addButton((b) =>
				b.setButtonText('检测').onClick(async () => {
					const p = await this.plugin.describeFont();
					b.setButtonText(p ? '可用' : '未找到');
				})
			);

		containerEl.createEl('h3', { text: '翻译' });

		new Setting(containerEl)
			.setName('翻译引擎')
			.setDesc('选中文字用「翻译」工具即可看到译文。Google 免费端点在部分网络环境下不可达，可换 MyMemory。')
			.addDropdown((d) =>
				d
					.addOption('google', 'Google 免费端点（默认）')
					.addOption('mymemory', 'MyMemory（免密钥）')
					.addOption('custom', '自定义接口')
					.setValue(this.plugin.settings.translateEngine)
					.onChange(async (v) => {
						this.plugin.settings.translateEngine = v as any;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('源语言')
			.setDesc('MyMemory 必须填具体语言（如 en）；Google 可填 auto 自动检测（国内通常不可达）。')
			.addText((t) =>
				t
					.setPlaceholder('en')
					.setValue(this.plugin.settings.translateSource)
					.onChange(async (v) => {
						this.plugin.settings.translateSource = v.trim() || 'en';
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('目标语言')
			.setDesc('BCP-47 代码，例如 zh-CN、en、ja。')
			.addText((t) =>
				t
					.setPlaceholder('zh-CN')
					.setValue(this.plugin.settings.translateTarget)
					.onChange(async (v) => {
						this.plugin.settings.translateTarget = v.trim() || 'zh-CN';
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('自定义翻译接口')
			.setDesc('仅在引擎选「自定义接口」时使用。用 {q} 与 {tl} 作占位符，返回纯文本或含 text/translation 字段的 JSON。')
			.addText((t) =>
				t
					.setPlaceholder('https://example.com/api?q={q}&to={tl}')
					.setValue(this.plugin.settings.translateCustomUrl)
					.onChange(async (v) => {
						this.plugin.settings.translateCustomUrl = v.trim();
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl('h3', { text: '工具栏' });

		new Setting(containerEl)
			.setName('恢复工具栏默认位置')
			.setDesc('工具栏可直接拖动：松手吸附到最近的一条边——左右为竖排，上下为横排，位置会记住。双击握把可折叠。')
			.addButton((b) =>
				b.setButtonText('恢复默认').onClick(async () => {
					this.plugin.settings.toolbarSide = 'left';
					this.plugin.settings.toolbarTop = 96;
					this.plugin.settings.toolbarLeft = 120;
					await this.plugin.saveSettings();
					this.plugin.activePdfView?.engine?.applyToolbarPosPublic();
				})
			);

		containerEl.createEl('h3', { text: '使用要点' });
		const ul = containerEl.createEl('ul', { cls: 'pa-settings-tips' });
		for (const t of [
			'选中文字即自动高亮；弹窗里可切换高亮 / 下划线 / 删除线 / 波浪线并写批注。',
			'工具栏左上角的握把可拖动整条工具栏，双击握把折叠；位置会记住。',
			'「选择文本」工具只选中不批注，选中后浮出 复制 / 高亮 / 翻译 / 批注 小工具条。',
			'「翻译」工具选中即出双语面板，可复制译文或插入笔记。',
			'编辑 PDF 请点工具栏的方形笔图标，或命令面板「切换 PDF 编辑模式」。',
			'快捷键：1–8 切换标注工具，9 选择文本，0 翻译，V 浏览，E 擦除，Ctrl/⌘ + 滚轮缩放。',
			'右键任意批注可快速编辑；「擦除」模式下点击批注即删除。',
			'批注保存在与 PDF 同目录的 <文件名>.pdf.annot.json，可随库同步。',
			'编辑模式的文本框写入的是真实文本（可选中、可搜索），不是图片。',
			'PDF 无法修改原有排版文字：请用「涂白 + 文本框」覆盖，这是 PDF 格式本身的限制。',
		]) {
			ul.createEl('li', { text: t });
		}
	}
}
