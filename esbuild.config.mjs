import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';

const prod = process.argv.includes('production');

/**
 * pdf.js 的 worker 以文本形式内联，运行时转成 Blob URL 启动经典 Worker。
 * 这样插件目录无需暴露额外入口文件，也不会受 file:// 协议限制。
 */
const workerPlugin = {
	name: 'pdf-worker-inline',
	setup(build) {
		build.onResolve({ filter: /^virtual:pdfworker$/ }, () => ({ path: 'worker', namespace: 'vworker' }));
		build.onLoad({ filter: /.*/, namespace: 'vworker' }, () => {
			const file = path.join('node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.js');
			const src = fs.readFileSync(file, 'utf8');
			return { contents: `export default ${JSON.stringify(src)};`, loader: 'js' };
		});
	},
};

const external = [
	'obsidian',
	'electron',
	'fs',
	'path',
	'os',
	'crypto',
	'child_process',
	'http',
	'https',
	'url',
	'util',
	'stream',
	'zlib',
	'buffer',
	'canvas',
	'node:fs',
	'node:path',
];

function copyDir(src, dst) {
	if (!fs.existsSync(src)) return;
	fs.mkdirSync(dst, { recursive: true });
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		const s = path.join(src, entry.name);
		const d = path.join(dst, entry.name);
		if (entry.isDirectory()) copyDir(s, d);
		else fs.copyFileSync(s, d);
	}
}

function prepareAssets() {
	fs.rmSync('assets', { recursive: true, force: true });
	copyDir(path.join('node_modules', 'pdfjs-dist', 'cmaps'), path.join('assets', 'cmaps'));
	copyDir(path.join('node_modules', 'pdfjs-dist', 'standard_fonts'), path.join('assets', 'standard_fonts'));
	const cmaps = fs.existsSync('assets/cmaps') ? fs.readdirSync('assets/cmaps').length : 0;
	const fonts = fs.existsSync('assets/standard_fonts') ? fs.readdirSync('assets/standard_fonts').length : 0;
	console.log(`[assets] cmaps=${cmaps} standard_fonts=${fonts}`);
}

function pack() {
	const out = path.join('release', 'pdf-margin-annotator');
	fs.rmSync('release', { recursive: true, force: true });
	fs.mkdirSync(out, { recursive: true });
	for (const f of ['main.js', 'manifest.json', 'styles.css']) {
		if (fs.existsSync(f)) fs.copyFileSync(f, path.join(out, f));
	}
	copyDir('assets', path.join(out, 'assets'));
	console.log(`[pack] ${out}`);
}

const ctx = await esbuild.context({
	entryPoints: ['src/main.ts'],
	bundle: true,
	external,
	format: 'cjs',
	target: 'es2018',
	logLevel: 'info',
	sourcemap: prod ? false : 'inline',
	treeShaking: true,
	outfile: 'main.js',
	minify: prod,
	legalComments: 'none',
	define: { 'process.env.NODE_ENV': JSON.stringify(prod ? 'production' : 'development') },
	plugins: [workerPlugin],
});

await ctx.rebuild();
prepareAssets();
if (prod) pack();
await ctx.dispose();
