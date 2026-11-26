/**
 * 共享类型与常量
 */

export type AnnoType = 'highlight' | 'underline' | 'strikeout' | 'squiggly' | 'box' | 'pen' | 'note' | 'stamp';
export type ToolId = 'select' | Exclude<AnnoType, 'stamp'> | 'stamp' | 'eraser' | 'textselect' | 'translate';
export type DisplayMode = 'margin' | 'sidebar' | 'both';

/** 图章（对应 UPDF 的默认签章） */
export interface StampDef {
	key: string;
	label: string;
	ink: string;
}

export const STAMPS: StampDef[] = [
	{ key: 'approved', label: '批准', ink: '#2f9e44' },
	{ key: 'reviewed', label: '已阅', ink: '#1971c2' },
	{ key: 'important', label: '重要', ink: '#e03131' },
	{ key: 'doubt', label: '存疑', ink: '#f08c00' },
	{ key: 'void', label: '作废', ink: '#868e96' },
];

/** 编辑模式下写入 PDF 的对象 */
export type EditObjType = 'text' | 'image' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'whiteout' | 'ink' | 'retouch';

export interface EditObj {
	id: string;
	/** 原始页码（1 基），页面重排后由 writePdf 负责映射 */
	page: number;
	type: EditObjType;
	rect: NormRect;
	text?: string;
	/** 字号，单位为 PDF 点 */
	fontSize?: number;
	color?: string;
	/** 覆盖式改字的遮盖底色 */
	bg?: string;
	image?: string;
	points?: number[][];
	strokeWidth?: number;
	/**
	 * 改字：这一行原文在文字层里由几段组成。
	 * 写入时用它校验内容流定位是否可靠，对不上就只覆盖、不删原文。
	 */
	expect?: number;
}

/** 页面计划条目 */
export type PagePlanEntry =
	| { kind: 'src'; src: number; rotate: number }
	| { kind: 'blank'; width: number; height: number; rotate: number };

/** 归一化矩形：相对页面左上角的比例坐标（0~1），与缩放无关 */
export interface NormRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface PDFAnnotation {
	id: string;
	type: AnnoType;
	/** 1 基页码 */
	page: number;
	/** 调色板 key */
	color: string;
	rects: NormRect[];
	/** 选中的原文 */
	text: string;
	/** 用户批注 */
	note: string;
	/** 批注者昵称（新建时自动记为当前用户，老批次留空则显示系统用户名） */
	author?: string;
	/** 手绘轨迹（归一化点集） */
	points?: number[][];
	/** 线宽（手绘 / 形状描边），单位与界面像素一致 */
	strokeWidth?: number;
	/** 区域框选的缩略图（dataURL，用于页边卡片） */
	thumb?: string;
	/** 页边卡片强制放置的一侧 */
	side?: 'left' | 'right';
	collapsed?: boolean;
	/** 图章类型 */
	stampKey?: string;
	createdAt: number;
	updatedAt: number;
}

export interface AnnoFile {
	version: number;
	source: string;
	updatedAt: number;
	annotations: PDFAnnotation[];
}

export interface PaletteEntry {
	key: string;
	label: string;
	/** 高亮填充色（浅） */
	fill: string;
	/** 线条/文字色（深） */
	ink: string;
}

/**
 * 调色板：只保留 8 色（用户指定，红框内 8 个）。
 * 顺序 = 原调色板的两行读序：第一行前 6 个 + 第二行的青柠、紫红。
 */
export const PALETTE: PaletteEntry[] = [
	{ key: 'yellow', label: '黄', fill: '#ffe066', ink: '#c99700' },
	{ key: 'green', label: '绿', fill: '#a9e9b0', ink: '#2f9e44' },
	{ key: 'blue', label: '蓝', fill: '#a5d8ff', ink: '#1971c2' },
	{ key: 'pink', label: '粉', fill: '#ffc9d9', ink: '#d6336c' },
	{ key: 'purple', label: '紫', fill: '#d0bfff', ink: '#7048e8' },
	{ key: 'gray', label: '灰', fill: '#dee2e6', ink: '#495057' },
	{ key: 'lime', label: '青柠', fill: '#e6f59b', ink: '#8ba300' },
	{ key: 'violet', label: '紫红', fill: '#f5c6f0', ink: '#a61e96' },
];

export function paletteOf(key: string): PaletteEntry {
	return PALETTE.find((p) => p.key === key) ?? PALETTE[0];
}

export interface ToolDef {
	id: ToolId;
	label: string;
	icon: string;
	hint: string;
}

export const TOOLS: ToolDef[] = [
	{ id: 'highlight', label: '高亮', icon: 'highlighter', hint: '选中文字即高亮（默认是「选择文本」，不自动高亮）' },
	{ id: 'underline', label: '下划线', icon: 'underline', hint: '选中文字加下划线' },
	{ id: 'strikeout', label: '删除线', icon: 'strikethrough', hint: '选中文字加删除线' },
	{ id: 'squiggly', label: '波浪线', icon: 'waves', hint: '选中文字加波浪线强调' },
	{ id: 'box', label: '框选', icon: 'square-dashed', hint: '拖拽框选区域（如图表），卡片会带缩略图' },
	{ id: 'pen', label: '手绘', icon: 'pencil', hint: '自由手绘圈画' },
	{ id: 'note', label: '便签', icon: 'sticky-note', hint: '在任意位置添加纯文字批注' },
	{ id: 'stamp', label: '图章', icon: 'stamp', hint: '在页面上盖图章（批准 / 已阅 / 重要 …）' },
	{ id: 'textselect', label: '选择文本', icon: 'text-cursor-input', hint: '自由选择文字，选中后可复制或翻译（不生成批注）' },
	{ id: 'translate', label: '翻译', icon: 'languages', hint: '选中文字后立即翻译为中文' },
	{ id: 'select', label: '浏览', icon: 'mouse-pointer-2', hint: '只读：点批注可编辑，文字不可选中' },
	{ id: 'eraser', label: '擦除', icon: 'eraser', hint: '点击批注即删除' },
];

/**
 * 支持「线宽」的工具：线宽不再是工具栏里单独的一个按钮，
 * 而是收在这些工具自己的按钮里（按钮右下角的小三角）。
 */
export const WIDTH_TOOLS: ToolId[] = ['pen', 'box', 'underline', 'strikeout', 'squiggly'];

/** 可选线宽（px / pt） */
export const WIDTH_STEPS = [1, 2, 3, 5, 8];

export function uid(): string {
	return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function clamp(v: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, v));
}

export function cloneRect(r: NormRect): NormRect {
	return { x: r.x, y: r.y, w: r.w, h: r.h };
}

/** 合并同一行内相邻的矩形，避免高亮被拆成碎片 */
export function mergeLineRects(rects: NormRect[]): NormRect[] {
	if (rects.length <= 1) return rects;
	const sorted = [...rects].sort((a, b) => (Math.abs(a.y - b.y) < 0.006 ? a.x - b.x : a.y - b.y));
	const out: NormRect[] = [];
	for (const r of sorted) {
		const last = out[out.length - 1];
		if (last && Math.abs(last.y - r.y) < 0.006 && r.x <= last.x + last.w + 0.012) {
			const right = Math.max(last.x + last.w, r.x + r.w);
			const bottom = Math.max(last.y + last.h, r.y + r.h);
			last.x = Math.min(last.x, r.x);
			last.y = Math.min(last.y, r.y);
			last.w = right - last.x;
			last.h = bottom - last.y;
		} else {
			out.push({ ...r });
		}
	}
	return out;
}
