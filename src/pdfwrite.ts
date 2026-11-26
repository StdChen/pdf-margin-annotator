import { PDFDocument, PDFPage, PDFFont, PDFName, StandardFonts, degrees, rgb, LineCapStyle } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { EditObj, NormRect, PagePlanEntry, PDFAnnotation, paletteOf, STAMPS } from './types';
import { blankTextInStreams, SpaceRect } from './pdftext';

export interface PointInfo {
	/** PDF 用户空间坐标（原点左下，单位 pt） */
	x: number;
	y: number;
	/** 该旋转下的页面显示尺寸（pt），用于换算字号与线宽 */
	vw: number;
	vh: number;
}

/** 归一化显示坐标 -> PDF 用户空间坐标 */
export type PointConv = (pageIndex0: number, nx: number, ny: number, rotationDeg: number) => Promise<PointInfo>;

export interface WriteOptions {
	bytes: Uint8Array;
	/** 页面计划；null 表示保持原页序 */
	plan?: PagePlanEntry[] | null;
	objects?: EditObj[];
	annotations?: PDFAnnotation[];
	flatten?: boolean;
	/** 扁平化时是否把批注正文也画进页面 */
	flattenNotes?: boolean;
	fontBytes?: Uint8Array | null;
	conv: PointConv;
	/** 写入过程中的问题（例如字体缺失导致某段文字无法落字），由调用方提示用户 */
	warnings?: string[];
}

function hexToRgb(hex: string) {
	const h = (hex || '#000000').replace('#', '');
	const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
	const n = parseInt(full, 16);
	return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function isAscii(s: string) {
	return /^[\x20-\x7E\s]*$/.test(s);
}

/** 逐字符换行（对中英混排都安全） */
function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
	const lines: string[] = [];
	for (const para of text.split(/\r?\n/)) {
		let line = '';
		for (const ch of para) {
			const next = line + ch;
			if (font.widthOfTextAtSize(next, size) > maxWidth && line) {
				lines.push(line);
				line = ch;
			} else {
				line = next;
			}
		}
		lines.push(line);
	}
	return lines;
}

interface Fonts {
	body: PDFFont;
	latin: PDFFont;
	/** 是否成功嵌入中文字体（false 时非 ASCII 文字无法落字） */
	cjk: boolean;
}

async function embedFonts(out: PDFDocument, fontBytes?: Uint8Array | null): Promise<Fonts> {
	const latin = await out.embedFont(StandardFonts.Helvetica);
	let body = latin;
	let cjk = false;
	if (fontBytes && fontBytes.byteLength > 0) {
		try {
			body = await out.embedFont(fontBytes, { subset: true });
			cjk = true;
		} catch (e) {
			console.warn('[PDF Annotator] 中文字体嵌入失败，回退 Helvetica（非 ASCII 字符会丢失）', e);
		}
	}
	return { body, latin, cjk };
}

/** 该字体能否编码这段文字（不能编码时 pdf-lib 会抛错，宁可提前判断） */
function canEncode(font: PDFFont, text: string): boolean {
	try {
		font.encodeText(text);
		return true;
	} catch {
		return false;
	}
}

function pickFont(text: string, fonts: Fonts): PDFFont {
	if (isAscii(text) && canEncode(fonts.latin, text)) return fonts.latin;
	if (canEncode(fonts.body, text)) return fonts.body;
	return fonts.latin;
}

async function bboxOf(conv: PointConv, page0: number, r: NormRect, rot: number) {
	const a = await conv(page0, r.x, r.y, rot);
	const b = await conv(page0, r.x + r.w, r.y + r.h, rot);
	return {
		x: Math.min(a.x, b.x),
		y: Math.min(a.y, b.y),
		w: Math.abs(b.x - a.x),
		h: Math.abs(b.y - a.y),
		vw: a.vw,
		vh: a.vh,
	};
}

/* ------------------------------------------------------------------ *
 * 真正删掉原文（内容流层的文字删除）
 * ------------------------------------------------------------------ */

/** FlateDecode → 原始字节；不是 flate 或环境不支持时返回 null */
async function inflateBytes(bytes: Uint8Array): Promise<Uint8Array | null> {
	const DS: any = (globalThis as any).DecompressionStream;
	if (!DS) return null;
	try {
		const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DS('deflate'));
		const buf = await new Response(stream as any).arrayBuffer();
		return new Uint8Array(buf);
	} catch {
		return null;
	}
}

/** 取内容流的解码后字节；无法安全解码时返回 null */
async function decodeContentStream(doc: PDFDocument, entry: any): Promise<Uint8Array | null> {
	const s: any = doc.context.lookup(entry);
	if (!s) return null;
	// pdf-lib 自己生成的流（如 normalize 插入的 q/Q）已是未编码文本
	if (typeof s.getUnencodedContents === 'function' && typeof s.asUint8Array !== 'function') {
		return s.getUnencodedContents();
	}
	if (typeof s.asUint8Array !== 'function') return null;
	const dict = s.dict;
	if (!dict) return null;
	const parms = dict.get(PDFName.of('DecodeParms'));
	if (parms) return null;
	const filter = dict.get(PDFName.of('Filter'));
	let name = '';
	if (filter) {
		if (typeof (filter as any).asString === 'function' && !(filter as any).get) name = (filter as any).asString();
		else if (typeof (filter as any).get === 'function' && typeof (filter as any).size === 'function' && (filter as any).size() > 0) {
			const first: any = (filter as any).get(0);
			name = typeof first?.asString === 'function' ? first.asString() : '';
		}
	}
	const raw: Uint8Array = s.asUint8Array();
	if (!name) return raw;
	if (name === '/FlateDecode') return await inflateBytes(raw);
	return null;
}

/**
 * 把一页内容流里落在 rects 内的文字真正删除。
 *
 * 安全阀：真实期刊 PDF 常把同一行拆成多段、且每段带微小纵向漂移，纯坐标匹配
 * 可能命中相邻行 —— 那样「改一行」会把别的行删掉，比不删更糟。所以这里要求
 * 命中段数与预期（UI 侧那行文字层片段数）一致；不一致就整页放弃删除，
 * 退回「精确覆盖」，视觉正确、只是底层文字还在。
 *
 * @returns removed 删除的字符串个数；skipped 为 true 表示校验未通过、未改动
 */
async function stripTextInPage(
	doc: PDFDocument,
	page: PDFPage,
	rects: SpaceRect[],
	expect: number
): Promise<{ removed: number; skipped: boolean }> {
	const node: any = page.node;
	try {
		node.normalize();
	} catch {
		return { removed: 0, skipped: false };
	}
	const contents: any = node.Contents?.();
	if (!contents || typeof contents.size !== 'function') return { removed: 0, skipped: false };
	const n = contents.size();
	const entries: any[] = [];
	const decoded: Uint8Array[] = [];
	for (let i = 0; i < n; i++) {
		const entry = contents.get(i);
		const data = await decodeContentStream(doc, entry);
		if (!data) return { removed: 0, skipped: false }; // 有一流读不了就整页放弃，避免状态错位
		entries.push(entry);
		decoded.push(data);
	}
	if (!decoded.length) return { removed: 0, skipped: false };

	const res = blankTextInStreams(decoded, rects);
	if (!res.removed) return { removed: 0, skipped: false };
	if (expect > 0 && res.removed !== expect) {
		console.warn(`[PDF Annotator] 原文定位校验未通过（预期 ${expect} 段，命中 ${res.removed} 段），改为覆盖式改字`);
		return { removed: 0, skipped: true };
	}

	const next: any[] = [];
	for (let i = 0; i < entries.length; i++) {
		if (res.streams[i] === decoded[i]) {
			next.push(entries[i]);
			continue;
		}
		const stream = doc.context.flateStream(res.streams[i]);
		next.push(doc.context.register(stream));
	}
	node.set(PDFName.of('Contents'), doc.context.obj(next));
	return { removed: res.removed, skipped: false };
}

/* ------------------------------------------------------------------ *
 * 主写入流程
 * ------------------------------------------------------------------ */

export async function writePdf(opts: WriteOptions): Promise<Uint8Array> {
	const src = await PDFDocument.load(opts.bytes, { ignoreEncryption: true, updateMetadata: false });
	const total = src.getPageCount();
	const plan: PagePlanEntry[] =
		opts.plan && opts.plan.length
			? opts.plan
			: Array.from({ length: total }, (_, i) => ({ kind: 'src', src: i, rotate: 0 } as PagePlanEntry));

	const out = await PDFDocument.create();
	out.registerFontkit(fontkit);

	const pages: PDFPage[] = [];
	for (const e of plan) {
		let page: PDFPage;
		if (e.kind === 'src') {
			// copyPages 会按调用顺序追加到新文档末尾，保证页序即计划顺序
			const [copiedPage] = await out.copyPages(src, [e.src]);
			page = copiedPage;
			out.addPage(page);
		} else {
			page = out.addPage([e.width, e.height]);
		}
		const base = e.kind === 'src' ? src.getPage(e.src).getRotation().angle + e.rotate : e.rotate;
		page.setRotation(degrees(((base % 360) + 360) % 360));
		pages.push(page);
	}

	const fonts = await embedFonts(out, opts.fontBytes);

	// 原页码 -> 新页（可能多页，例如复制页）
	const targets = new Map<number, { page: PDFPage; rot: number }[]>();
	plan.forEach((e, i) => {
		if (e.kind !== 'src') return;
		const arr = targets.get(e.src) ?? [];
		arr.push({ page: pages[i], rot: e.rotate });
		targets.set(e.src, arr);
	});

	// 覆盖式改字之前，先把原文从内容流里真正删掉
	// （只画底色矩形的话，复制/搜索拿到的还是旧文字，等于贴纸）
	const retouchRects = new Map<PDFPage, SpaceRect[]>();
	// 每页预期要删掉的文字层片段数（UI 侧那行由几个 span 组成），用于校验定位是否可靠
	const retouchExpect = new Map<PDFPage, number>();
	for (const obj of opts.objects ?? []) {
		if (obj.type !== 'retouch') continue;
		const list = targets.get(obj.page - 1);
		if (!list) continue;
		for (const t of list) {
			const box = await bboxOf(opts.conv, obj.page - 1, obj.rect, t.rot);
			const arr = retouchRects.get(t.page) ?? [];
			arr.push({ x0: box.x, y0: box.y, x1: box.x + box.w, y1: box.y + box.h });
			retouchRects.set(t.page, arr);
			retouchExpect.set(t.page, (retouchExpect.get(t.page) ?? 0) + (obj.expect ?? 0));
		}
	}
	for (const [pg, rects] of retouchRects) {
		try {
			const r = await stripTextInPage(out, pg, rects, retouchExpect.get(pg) ?? 0);
			if (r.removed) console.log('[PDF Annotator] 已从内容流删除原文片段:', r.removed);
			if (r.skipped) {
				opts.warnings?.push('这本 PDF 的原文定位不可靠，本次只做了覆盖（视觉正确，但复制仍可能拿到旧文字）');
			}
		} catch (e) {
			console.warn('[PDF Annotator] 原文删除失败，退回覆盖式改字（视觉一致，但底层文字仍在）', e);
		}
	}

	for (const obj of opts.objects ?? []) {
		const list = targets.get(obj.page - 1);
		if (!list) continue;
		for (const t of list) {
			try {
				await drawEditObj(out, t.page, obj, opts.conv, fonts, t.rot, opts);
			} catch (e) {
				console.error('[PDF Annotator] 写入对象失败', obj.type, e);
				opts.warnings?.push(`${obj.type} 写入失败：${(e as any)?.message ?? e}`);
			}
		}
	}

	if (opts.flatten) {
		for (const anno of opts.annotations ?? []) {
			const list = targets.get(anno.page - 1);
			if (!list) continue;
			for (const t of list) {
				try {
					await drawAnnotation(t.page, anno, opts.conv, fonts, t.rot, opts.flattenNotes !== false);
				} catch (e) {
					console.error('[PDF Annotator] 扁平化批注失败', anno.type, e);
				}
			}
		}
	}

	return await out.save({ useObjectStreams: true });
}

/* ------------------------------------------------------------------ *
 * 编辑对象
 * ------------------------------------------------------------------ */

async function drawEditObj(doc: PDFDocument, page: PDFPage, obj: EditObj, conv: PointConv, fonts: Fonts, rot: number, opts?: WriteOptions) {
	const p0 = obj.page - 1;
	const box = await bboxOf(conv, p0, obj.rect, rot);

	switch (obj.type) {
		case 'text': {
			const text = (obj.text ?? '').trim();
			if (!text) return;
			const size = obj.fontSize && obj.fontSize > 1 ? obj.fontSize : Math.max(8, obj.rect.h * box.vh * 0.55);
			const font = pickFont(text, fonts);
			const baselineNy = Math.min(0.999, obj.rect.y + size / Math.max(1, box.vh));
			const base = await conv(p0, obj.rect.x, baselineNy, rot);
			const maxWidth = obj.rect.w * box.vw;
			const lines = maxWidth > 4 ? wrapText(text, font, size, maxWidth) : [text];
			let y = base.y;
			for (const line of lines) {
				if (!line) {
					y -= size * 1.35;
					continue;
				}
				page.drawText(line, {
					x: base.x,
					y,
					size,
					font,
					color: hexToRgb(obj.color ?? '#111111'),
					rotate: degrees(rot),
				});
				y -= size * 1.35;
			}
			return;
		}
		case 'retouch': {
			// 覆盖式改字：先用页面底色盖住原文，再在同一位置写入新文字。
			// 注意：矩形在 PDF 用户空间里本就是轴对齐的（/Rotate 由阅读器施加），
			// 不能再给矩形加 rotate，否则旋转页上遮盖块会错位。
			// 稍微外扩 0.4pt：盖住字形的出头与抗锯齿边缘，避免露出一条残影
			const PAD = 0.4;
			page.drawRectangle({
				x: box.x - PAD,
				y: box.y - PAD,
				width: box.w + PAD * 2,
				height: box.h + PAD * 2,
				color: hexToRgb(obj.bg ?? '#ffffff'),
				borderWidth: 0,
			});
			const text = (obj.text ?? '').trim();
			if (!text) return;
			const font = pickFont(text, fonts);
			if (!canEncode(font, text)) {
				// 没有中文字体时宁可只是抹掉原文，也不要画出一堆问号/方框
				console.warn('[PDF Annotator] 字体无法编码该文字，仅抹除原文', text.slice(0, 20));
				opts?.warnings?.push(
					`p.${obj.page} 的新文字含当前字体无法编码的字符（多为中文），已只抹除原文；请在设置里指定中文字体 .ttf（如 C:/Windows/Fonts/simhei.ttf）`
				);
				return;
			}
			// 整行原文已被删掉，右侧是空的 —— 允许新文字向右自然延伸，
			// 不要为了塞进原矩形而缩成 4pt 或折行压到下一行（那是「很蠢」的来源）。
			const startX = box.x + Math.max(0.6, box.w * 0.012);
			const roomRight = Math.max(8, box.vw - startX - 6);
			let size = obj.fontSize && obj.fontSize > 1 ? obj.fontSize : Math.max(6, box.h * 0.62);
			const fits = (t: string, s: number) => {
				try {
					return font.widthOfTextAtSize(t, s) <= roomRight;
				} catch {
					return true;
				}
			};
			if (!fits(text, size)) {
				let s = size;
				while (s > 4 && !fits(text, s)) s -= 0.25;
				size = Math.max(4, s);
			}
			const baseline = box.y + Math.max(0, (box.h - size) * 0.5) + size * 0.16;
			// 把「基线 + 起点」换算回归一化坐标，再用 conv 反推方向：
			// 这样 /Rotate 90 / 180 / 270 的页面也能把文字排在正确的位置与方向。
			const f = (baseline - box.y) / Math.max(1e-6, box.h); // 0 = 底边, 1 = 顶边
			const nx = obj.rect.x + (startX - box.x) / Math.max(1, box.vw);
			const ny = obj.rect.y + (1 - f) * obj.rect.h;
			const a0 = await conv(p0, nx, ny, rot);
			const a1 = await conv(p0, Math.min(0.999, nx + 0.01), ny, rot);
			const ang = (Math.atan2(a1.y - a0.y, a1.x - a0.x) * 180) / Math.PI;
			page.drawText(text, {
				x: a0.x,
				y: a0.y,
				size,
				font,
				color: hexToRgb(obj.color ?? '#111111'),
				rotate: degrees(Math.abs(ang) < 0.01 ? 0 : ang),
			});
			return;
		}
		case 'image': {
			if (!obj.image) return;
			const raw = obj.image.split(',')[1] ?? '';
			const bin = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
			const img = obj.image.startsWith('data:image/png') ? await doc.embedPng(bin) : await doc.embedJpg(bin);
			page.drawImage(img, { x: box.x, y: box.y, width: box.w, height: box.h, rotate: degrees(rot) });
			return;
		}
		case 'rect':
		case 'whiteout': {
			page.drawRectangle({
				x: box.x,
				y: box.y,
				width: box.w,
				height: box.h,
				color: hexToRgb(obj.type === 'whiteout' ? obj.color ?? '#ffffff' : obj.color ?? '#ffffff'),
				opacity: obj.type === 'whiteout' ? 1 : 0.18,
				borderOpacity: 1,
				borderColor: obj.type === 'whiteout' ? undefined : hexToRgb(obj.color ?? '#1971c2'),
				borderWidth: obj.type === 'whiteout' ? 0 : 1.4,
			});
			return;
		}
		case 'ellipse': {
			page.drawEllipse({
				x: box.x + box.w / 2,
				y: box.y + box.h / 2,
				xScale: box.w / 2,
				yScale: box.h / 2,
				color: hexToRgb(obj.color ?? '#1971c2'),
				opacity: 0.14,
				borderColor: hexToRgb(obj.color ?? '#1971c2'),
				borderWidth: 1.4,
			});
			return;
		}
		case 'line':
		case 'arrow': {
			const thickness = obj.strokeWidth ?? 1.6;
			const color = hexToRgb(obj.color ?? '#e03131');
			const start = { x: box.x, y: box.y + box.h };
			const end = { x: box.x + box.w, y: box.y };
			page.drawLine({ start, end, thickness, color, lineCap: LineCapStyle.Round });
			if (obj.type === 'arrow') {
				const ang = Math.atan2(start.y - end.y, end.x - start.x);
				const len = Math.min(14, Math.max(6, thickness * 4));
				for (const sign of [1, -1]) {
					const a = ang + sign * 0.44;
					page.drawLine({
						start: end,
						end: { x: end.x - len * Math.cos(a), y: end.y - len * Math.sin(a) },
						thickness,
						color,
						lineCap: LineCapStyle.Round,
					});
				}
			}
			return;
		}
		case 'ink': {
			const pts = obj.points ?? [];
			if (pts.length < 2) return;
			const thickness = obj.strokeWidth ?? 1.8;
			const color = hexToRgb(obj.color ?? '#111111');
			let prev: { x: number; y: number } | null = null;
			for (const q of pts) {
				const cur = await conv(p0, q[0], q[1], rot);
				if (prev) page.drawLine({ start: prev, end: cur, thickness, color, lineCap: LineCapStyle.Round });
				prev = { x: cur.x, y: cur.y };
			}
			return;
		}
	}
}

/* ------------------------------------------------------------------ *
 * 批注扁平化
 * ------------------------------------------------------------------ */

async function drawAnnotation(
	page: PDFPage,
	a: PDFAnnotation,
	conv: PointConv,
	fonts: Fonts,
	rot: number,
	withNotes: boolean
) {
	const p0 = a.page - 1;
	const pal = paletteOf(a.color);

	const line = async (r: NormRect, yFactor: number, thickness = 1.6, color = pal.ink) => {
		const l = await conv(p0, r.x, r.y + r.h * yFactor, rot);
		const rr = await conv(p0, r.x + r.w, r.y + r.h * yFactor, rot);
		page.drawLine({
			start: { x: l.x, y: l.y },
			end: { x: rr.x, y: rr.y },
			thickness,
			color: hexToRgb(color),
			lineCap: LineCapStyle.Round,
		});
	};

	if (a.type === 'highlight') {
		for (const r of a.rects) {
			const b = await bboxOf(conv, p0, r, rot);
			page.drawRectangle({ x: b.x, y: b.y, width: b.w, height: b.h, color: hexToRgb(pal.fill), opacity: 0.42 });
		}
	} else if (a.type === 'underline') {
		for (const r of a.rects) await line(r, 0.97, a.strokeWidth ?? 1.6);
	} else if (a.type === 'strikeout') {
		for (const r of a.rects) await line(r, 0.5, a.strokeWidth ?? 1.6);
	} else if (a.type === 'squiggly') {
		for (const r of a.rects) {
			const steps = Math.max(6, Math.round(r.w * 220));
			let prev: { x: number; y: number } | null = null;
			for (let i = 0; i <= steps; i++) {
				const nx = r.x + (r.w * i) / steps;
				const ny = r.y + r.h * 0.95 + (i % 2 === 0 ? -0.0025 : 0.0025);
				const cur = await conv(p0, nx, ny, rot);
				if (prev) page.drawLine({ start: prev, end: cur, thickness: a.strokeWidth ?? 1.3, color: hexToRgb(pal.ink) });
				prev = { x: cur.x, y: cur.y };
			}
		}
	} else if (a.type === 'box') {
		for (const r of a.rects) {
			const b = await bboxOf(conv, p0, r, rot);
			page.drawRectangle({
				x: b.x,
				y: b.y,
				width: b.w,
				height: b.h,
				borderColor: hexToRgb(pal.ink),
				borderWidth: a.strokeWidth ?? 1.5,
				opacity: 0,
				borderOpacity: 1,
			});
		}
	} else if (a.type === 'pen') {
		const pts = a.points ?? [];
		let prev: { x: number; y: number } | null = null;
		for (const q of pts) {
			const cur = await conv(p0, q[0], q[1], rot);
			if (prev) page.drawLine({ start: prev, end: cur, thickness: a.strokeWidth ?? 1.8, color: hexToRgb(pal.ink), lineCap: LineCapStyle.Round });
			prev = { x: cur.x, y: cur.y };
		}
	} else if (a.type === 'stamp') {
		const r = a.rects[0];
		if (!r) return;
		const def = STAMPS.find((s) => s.key === a.stampKey) ?? STAMPS[1];
		const b = await bboxOf(conv, p0, r, rot);
		page.drawRectangle({
			x: b.x,
			y: b.y,
			width: b.w,
			height: b.h,
			borderColor: hexToRgb(def.ink),
			borderWidth: 2,
			opacity: 0,
			borderOpacity: 1,
		});
		const size = Math.max(7, b.h * 0.52);
		const font = pickFont(def.label, fonts);
		const tw = font.widthOfTextAtSize(def.label, size);
		page.drawText(def.label, {
			x: b.x + (b.w - tw) / 2,
			y: b.y + (b.h - size * 0.72) / 2,
			size,
			font,
			color: hexToRgb(def.ink),
		});
	}

	const noteText = (a.note ?? '').trim();
	if (!withNotes || !noteText) return;

	// 批注正文：贴在锚点右侧或下方的浅底文本框
	const anchor = a.rects?.[0];
	if (!anchor) return;
	const size = 7.5;
	const font = pickFont(noteText, fonts);
	const maxW = 150;
	const lines = wrapText(noteText, font, size, maxW);
	const lh = size * 1.42;
	const boxW = Math.min(maxW, Math.max(...lines.map((l) => font.widthOfTextAtSize(l, size)))) + 8;
	const boxH = lines.length * lh + 6;
	const base = await conv(p0, Math.min(0.72, anchor.x + anchor.w + 0.015), anchor.y, rot);
	page.drawRectangle({
		x: base.x,
		y: base.y - boxH,
		width: boxW,
		height: boxH,
		color: hexToRgb('#fffbe6'),
		borderColor: hexToRgb(pal.ink),
		borderWidth: 0.6,
		opacity: 0.95,
	});
	lines.forEach((l, i) => {
		page.drawText(l, {
			x: base.x + 4,
			y: base.y - boxH + 3 + (lines.length - 1 - i) * lh,
			size,
			font,
			color: hexToRgb('#333333'),
		});
	});
}

/* ------------------------------------------------------------------ *
 * 页面计划（页面管理）
 * ------------------------------------------------------------------ */

export async function readPageInfo(bytes: Uint8Array): Promise<{ width: number; height: number; rotate: number }[]> {
	const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
	return doc.getPages().map((p) => {
		const s = p.getSize();
		return { width: s.width, height: s.height, rotate: p.getRotation().angle };
	});
}
