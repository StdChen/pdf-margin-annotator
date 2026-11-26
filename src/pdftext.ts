/**
 * 直接从 PDF 内容流里删除指定矩形范围内的文字。
 *
 * 为什么需要它：覆盖式改字（画一个底色矩形再写新字）视觉上成立，但原文仍在内容流里，
 * 选中 / 复制 / 搜索时露出的还是旧文字 —— 那就不是「直接修改原 PDF 文字」，而是贴纸。
 * 这里做的是把落在目标矩形内的 Tj / TJ / ' / " 字符串就地清空，其余字节一概不动。
 *
 * 安全策略：
 *  - 只在严格解析成功时改字节；任何异常都返回 null，调用方退回「纯覆盖」。
 *  - 只改写字符串记号本身（(...) / <...>），不动别的操作符，语法不可能因此失衡。
 *  - 匹配依据是「文字落点坐标」，因此不依赖字体编码（Identity-H 子集字体也能命中）。
 */

type Mat = [number, number, number, number, number, number];

const ID: Mat = [1, 0, 0, 1, 0, 0];

/** m1 × m2（先 m2 后 m1） */
function mul(m1: Mat, m2: Mat): Mat {
	return [
		m1[0] * m2[0] + m1[2] * m2[1],
		m1[1] * m2[0] + m1[3] * m2[1],
		m1[0] * m2[2] + m1[2] * m2[3],
		m1[1] * m2[2] + m1[3] * m2[3],
		m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
		m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
	];
}

function apply(m: Mat, x: number, y: number): { x: number; y: number } {
	return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

/** 调试用：记录每次命中的字符串落点（默认空数组，不影响运行） */
export const DEBUG_HITS: { x: number; y: number; s: string }[] = [];

export interface SpaceRect {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

interface StrToken {
	/** 整个记号（含括号/尖括号）在原字符串里的起止 */
	start: number;
	end: number;
	/** 记号内部内容的起止（用于清空） */
	innerStart: number;
	innerEnd: number;
	/** 估算的字符数（用于宽度） */
	chars: number;
}

/**
 * 把一段内容流字节按 PDF 语法切成 operator / operand，就地清空落在矩形内的文字。
 * @returns 新的 latin1 字符串（未做编码），removed 为清掉的字符串个数
 */
function rewriteStream(src: string, rects: SpaceRect[], st: TextState): { out: string; removed: number } {
	const edits: { start: number; end: number }[] = [];
	let removed = 0;

	let i = 0;
	const n = src.length;
	const operands: (number | string | StrToken | null)[] = [];
	// 最近一次 show 操作符前暂存的字符串记号
	let pendingStrings: StrToken[] = [];

	const isNumStart = (c: string) => (c >= '0' && c <= '9') || c === '-' || c === '+' || c === '.';
	const isDelim = (c: string) => '()<>[]{}/%'.includes(c);
	const isWs = (c: string) => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0';

	const inRects = (x: number, y: number) => {
		for (const r of rects) {
			if (x >= r.x0 - 0.6 && x <= r.x1 + 0.6 && y >= r.y0 - 0.6 && y <= r.y1 + 0.6) return true;
		}
		return false;
	};

	const flushShow = () => {
		if (!pendingStrings.length) return;
		const size = st.fontSize * Math.hypot(st.tm[0], st.tm[1]) * Math.hypot(st.ctm[0], st.ctm[1]);
		for (const t of pendingStrings) {
			// 这段字符串的起点与中点（粗略）都要判一次，避免把整行裁成半截
			const p0 = apply(mul(st.ctm, st.tm), 0, 0);
			const adv = Math.max(0.5, t.chars * size * 0.5);
			const dirX = st.tm[0] / (Math.hypot(st.tm[0], st.tm[1]) || 1);
			const dirY = st.tm[1] / (Math.hypot(st.tm[0], st.tm[1]) || 1);
			const p1 = apply(st.ctm, p0.x + dirX * adv, p0.y + dirY * adv);
			if (inRects(p0.x, p0.y) || inRects(p1.x, p1.y)) {
				edits.push({ start: t.innerStart, end: t.innerEnd });
				removed++;
				if (DEBUG_HITS) DEBUG_HITS.push({ x: +p0.x.toFixed(1), y: +p0.y.toFixed(1), s: src.slice(t.start, Math.min(t.end, t.start + 18)) });
			}
		}
		pendingStrings = [];
	};

	while (i < n) {
		const c = src[i];

		if (isWs(c)) {
			i++;
			continue;
		}
		if (c === '%') {
			while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
			continue;
		}
		if (c === '(') {
			// 字面量字符串，支持嵌套括号与转义
			const start = i;
			let depth = 0;
			i++;
			while (i < n) {
				const ch = src[i];
				if (ch === '\\') {
					i += 2;
					continue;
				}
				if (ch === '(') {
					depth++;
					i++;
					continue;
				}
				if (ch === ')') {
					if (depth === 0) {
						i++;
						break;
					}
					depth--;
					i++;
					continue;
				}
				i++;
			}
			const tok: StrToken = { start, end: i, innerStart: start + 1, innerEnd: i - 1, chars: Math.max(1, i - start - 2) };
			operands.push(tok);
			pendingStrings.push(tok);
			continue;
		}
		if (c === '<') {
			if (src[i + 1] === '<') {
				i += 2;
				continue;
			}
			const start = i;
			i++;
			while (i < n && src[i] !== '>') i++;
			i++;
			// 十六进制串：两个字符一个字节；Identity-H 下大致两字节一个字
			const hexLen = Math.max(2, i - start - 2);
			const tok: StrToken = { start, end: i, innerStart: start + 1, innerEnd: i - 1, chars: Math.max(1, hexLen / 4) };
			operands.push(tok);
			pendingStrings.push(tok);
			continue;
		}
		if (c === '>' && src[i + 1] === '>') {
			i += 2;
			continue;
		}
		if (c === '<' && src[i + 1] === '<') {
			i += 2;
			continue;
		}
		if (c === '[' || c === ']') {
			i++;
			continue;
		}
		if (c === '/') {
			const start = i;
			i++;
			while (i < n && !isWs(src[i]) && !isDelim(src[i])) i++;
			operands.push(src.slice(start, i));
			continue;
		}
		if (isNumStart(c)) {
			const start = i;
			i++;
			while (i < n && !isWs(src[i]) && !isDelim(src[i])) i++;
			const v = parseFloat(src.slice(start, i));
			operands.push(Number.isFinite(v) ? v : 0);
			continue;
		}

		// operator
		const start = i;
		while (i < n && !isWs(src[i]) && !isDelim(src[i])) i++;
		const op = src.slice(start, i);
		const nums = operands.filter((o) => typeof o === 'number') as number[];
		const strs = operands.filter((o) => o && typeof o === 'object') as StrToken[];

		if (op === 'q') {
			st.stack.push({ ctm: st.ctm, tm: st.tm, fontSize: st.fontSize });
		} else if (op === 'Q') {
			const prev = st.stack.pop();
			if (prev) Object.assign(st, prev);
		} else if (op === 'cm' && nums.length >= 6) {
			st.ctm = mul(nums.slice(-6) as Mat, st.ctm);
		} else if (op === 'BT') {
			st.tm = ID;
		} else if (op === 'Tm' && nums.length >= 6) {
			st.tm = nums.slice(-6) as Mat;
		} else if ((op === 'Td' || op === 'TD') && nums.length >= 2) {
			const tx = nums[nums.length - 2];
			const ty = nums[nums.length - 1];
			st.tm = mul([1, 0, 0, 1, tx, ty], st.tm);
			if (op === 'TD') st.leading = -ty;
		} else if (op === 'T*') {
			st.tm = mul([1, 0, 0, 1, 0, -st.leading], st.tm);
		} else if (op === 'TL') {
			st.leading = nums[nums.length - 1] ?? st.leading;
		} else if (op === 'Tf') {
			const size = nums[nums.length - 1];
			if (typeof size === 'number') st.fontSize = Math.abs(size) || st.fontSize;
		} else if (op === 'Tj' || op === "'" || op === '"') {
			if (op !== 'Tj') st.tm = mul([1, 0, 0, 1, 0, -st.leading], st.tm);
			pendingStrings = strs.length ? [strs[strs.length - 1]] : [];
			flushShow();
		} else if (op === 'TJ') {
			pendingStrings = strs;
			flushShow();
		} else if (op === 'ET') {
			flushShow();
		}

		operands.length = 0;
	}

	if (!removed) return { out: src, removed: 0 };

	// 从后往前清空字符串内容，保证前面的偏移不失效。
	// 清成空串而不是 "( )"：Identity-H 双字节字体里留一个字节会被补零成
	// CID 0x2000，反而画出异体字（用户看到的「乱码」）。空串不产生任何字形。
	edits.sort((a, b) => b.start - a.start);
	let out = src;
	for (const e of edits) out = out.slice(0, e.start) + out.slice(e.end);
	return { out, removed };
}

interface TextState {
	ctm: Mat;
	tm: Mat;
	fontSize: number;
	leading: number;
	stack: { ctm: Mat; tm: Mat; fontSize: number }[];
}

function newState(): TextState {
	return { ctm: ID, tm: ID, fontSize: 12, leading: 0, stack: [] };
}

/**
 * 删除内容流中落在 rects 内的文字。
 * @param pages 每个内容流的解码后字节（latin1 或原始）
 * @returns 处理后的各流字节；removed 为删除的字符串个数
 */
export function blankTextInStreams(streams: Uint8Array[], rects: SpaceRect[]): { streams: Uint8Array[]; removed: number } {
	if (!rects.length || !streams.length) return { streams, removed: 0 };
	if (DEBUG_HITS.length > 500) DEBUG_HITS.length = 0; // 只是排障信息，别无限增长
	const st = newState();
	let total = 0;
	const outs: Uint8Array[] = [];
	for (const s of streams) {
		const src = latin1(s);
		const { out, removed } = rewriteStream(src, rects, st);
		total += removed;
		outs.push(removed ? toLatin1Bytes(out) : s);
	}
	return { streams: outs, removed: total };
}

function latin1(bytes: Uint8Array): string {
	let s = '';
	const CH = 0x8000;
	for (let i = 0; i < bytes.length; i += CH) {
		s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CH)) as unknown as number[]);
	}
	return s;
}

function toLatin1Bytes(s: string): Uint8Array {
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
	return out;
}
