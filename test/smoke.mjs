/**
 * End-to-end smoke test. Serves a tiny hostile knowledge base from a local
 * HTTP server, runs the CLI against it, and checks what landed on disk.
 *
 *   node test/smoke.mjs
 *
 * No network, no browser, no CI. Exits non-zero on the first failed assertion.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAssetStore, downloadAsset, localiseHtmlImages } from '../src/assets.mjs';
import { clipPage } from '../src/extract.mjs';
import { uniqueName } from '../src/filename.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scrape.mjs');

// A 1x1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const page = (title, body, extraHead = '') => `<!doctype html><html><head><title>${title}</title>
<meta property="og:site_name" content="Smoke &quot;KB&quot;">${extraHead}</head>
<body><nav><a href="/docs/a">A</a> <a href="/docs/b">B</a> <a href="/docs/c/">C</a></nav>
<main><article><h1>${title}</h1>${body}</article></main></body></html>`;

const LOREM = '<p>' + 'This is a paragraph of real prose so Readability has something to score. '.repeat(6) + '</p>';

// Wiki.js: the title sits outside the article, which is inert until its app runs.
const wikiJsPage = (title, contents) => `<!doctype html><html><head><title>${title} | Smoke Wiki</title>
<meta property="og:title" content="${title}"></head><body><div id="root"><page title="${title}">
<template slot="contents"><div>${contents}</div></template><template slot="comments"><div><comments></comments></div></template>
</page></div></body></html>`;
const wikiJsHeading = (level, text) => `<h${level} id="x" class="toc-header"><a class="toc-anchor" href="#x">¶</a> ${text}</h${level}>`;

// Cloudflare email obfuscation: key byte, then each byte XORed with it.
const cfEmail = (email, key = 0x80) => key.toString(16).padStart(2, '0')
  + [...Buffer.from(email)].map((b) => (b ^ key).toString(16).padStart(2, '0')).join('');

const ROUTES = {
  '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /docs/secret\n' },
  '/docs/a': {
    type: 'text/html',
    body: page('Alpha', `${LOREM}<p>See <a href="/docs/b">Beta</a> and <a href="/docs/c/">Gamma</a>, not <a href="/other/x">Other</a>.</p>
      <img src="/docs/pic.png" alt="pic"><img src="/docs/evil.md" alt="evil">`,
    '<meta name="date" content="not-a-date&#10;cssclasses: [evil]">'),
  },
  '/docs/b': { type: 'text/html', body: page('Beta', LOREM) },
  '/docs/c': { type: 'text/html', body: page('Gamma', `${LOREM}<a href="/docs/a#%E0">bad fragment back to Alpha</a>`) },
  '/docs/other-links': {
    type: 'text/html',
    body: page('Links', `${LOREM}<a href="/docs/secret">secret</a> <a href="/docs/r">redirect</a>`),
  },
  '/docs/secret': { type: 'text/html', body: page('Secret', LOREM) },
  '/docs/email': {
    type: 'text/html',
    body: page('Email', `${LOREM}<p>Write to <a href="/cdn-cgi/l/email-protection#${cfEmail('help@example.com')}">
      <span class="__cf_email__" data-cfemail="${cfEmail('help@example.com', 0x3c)}">[email&#160;protected]</span></a>
      or <span class="__cf_email__" data-cfemail="${cfEmail('sales@example.com')}">[email&#160;protected]</span>.</p>`),
  },
  '/docs/rouge': {
    type: 'text/html',
    body: page('Rouge', `${LOREM}
      <div class="language-python highlighter-rouge"><div class="highlight"><pre class="highlight"><code><span class="k">def</span> <span class="nf">f</span><span class="p">():</span>
    <span class="k">pass</span>
</code></pre></div></div>
      <div class="language-ruby"><div><pre><code>first block</code></pre></div><div><pre><code>second block</code></pre></div></div>`),
  },
  '/wiki/start': {
    type: 'text/html',
    body: wikiJsPage('Start', `${wikiJsHeading(1, 'Guides')}<ul><li><a href="/wiki/faq">Questions and answers</a></li></ul>`),
  },
  '/wiki/faq': {
    type: 'text/html',
    body: wikiJsPage('FAQ', `${LOREM}${wikiJsHeading(2, 'Why is the nozzle clogged?')}${LOREM}${wikiJsHeading(2, 'How do I level the bed?')}${LOREM}`),
  },
  '/kb/guides/one': {
    type: 'text/html',
    body: wikiJsPage('One', `${LOREM}<table><tr><td>Step</td><td><img src="/docs/pic.png"></td></tr>
      <tr><td>Next</td><td><img src="/other/pic.png"></td></tr></table><a href="/kb/guides/two">Two</a>`),
  },
  '/kb/guides/two': { type: 'text/html', body: wikiJsPage('Two', `${LOREM}<p><img src="/docs/pic.png"></p>`) },
  '/other/pic.png': { type: 'image/png', body: PNG },
  '/docs/r': { status: 302, location: '/other/x' },
  '/other/x': { type: 'text/html', body: page('Offsite', LOREM) },
  '/docs/pic.png': { type: 'image/png', body: PNG },
  '/docs/evil.md': { type: 'text/markdown', body: '# not an image\n' },
  '/docs/tricky.md': { type: 'image/png', body: PNG },
};

const server = http.createServer((req, res) => {
  const key = req.url.replace(/\?.*$/, '').replace(/(.)\/$/, '$1');
  const route = ROUTES[key];
  if (!route) { res.writeHead(404); res.end('nope'); return; }
  if (route.status === 302) { res.writeHead(302, { Location: route.location }); res.end(); return; }
  res.writeHead(200, { 'Content-Type': route.type });
  res.end(route.body);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wsmd-smoke-'));
// Async on purpose: a synchronous spawn would block this process, and the
// server the CLI is talking to lives in this process.
const run = (...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [CLI, ...args, '--out', tmp, '--delay', '0']);
  let err = '';
  let out = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => { out += d; });
  child.on('close', (code) => resolve({ code, err, out }));
});
const ls = async (dir) => (await fs.readdir(dir).catch(() => [])).sort();

let passed = 0;
const check = async (name, fn) => { await fn(); passed += 1; console.log(`  ok  ${name}`); };

try {
  // --- Run 1: a clean crawl -------------------------------------------------
  const r1 = await run(`${origin}/docs/a`, '--crawl', '--assets', '--index', '--wikilinks');
  await check('clean crawl exits 0', () => assert.equal(r1.code, 0, r1.err));
  await check('three notes plus index written', async () => {
    assert.deepEqual(await ls(tmp), ['Alpha.md', 'Beta.md', 'Gamma.md', 'Smoke KB.md']);
  });
  const notes = await ls(tmp);
  assert.deepEqual(notes, ['Alpha.md', 'Beta.md', 'Gamma.md', 'Smoke KB.md']);

  const alpha = await fs.readFile(path.join(tmp, 'Alpha.md'), 'utf8');
  await check('frontmatter injection is neutralised', () => {
    assert.ok(!/^cssclasses/m.test(alpha), alpha);
    assert.match(alpha, /^published: "not-a-date cssclasses: \[evil\]"$/m);
  });
  await check('site name with quotes gives valid index YAML', async () => {
    const index = await fs.readFile(path.join(tmp, 'Smoke KB.md'), 'utf8');
    assert.match(index, /^description: "Index of 3 pages clipped from Smoke \\"KB\\""$/m);
  });
  await check('offsite link was not crawled', () => assert.ok(!notes.includes('Offsite.md')));
  await check('wikilinks rewritten, bad fragment survives', async () => {
    assert.match(alpha, /\[\[Beta\]\]/);
    const gamma = await fs.readFile(path.join(tmp, 'Gamma.md'), 'utf8');
    assert.match(gamma, /\[\[Alpha#%E0\|bad fragment back to Alpha\]\]/);
  });
  await check('no .md written into attachments (private host guard via CLI)', async () => {
    const files = await ls(path.join(tmp, 'attachments'));
    assert.ok(files.every((f) => !f.endsWith('.md')), files.join(','));
  });
  await check('skipped assets are reported, not counted as failures', () => {
    assert.match(r1.err, /image link\(s\) left remote/);
    assert.ok(!/failure\(s\)/.test(r1.err), r1.err);
  });

  // --- Run 2: same again, nothing may be overwritten --------------------------
  const r2 = await run(`${origin}/docs/a`, '--crawl', '--index');
  await check('re-run skips existing notes and index', () => {
    assert.equal(r2.code, 0, r2.err);
    assert.match(r2.err, /3 already existed/);
    assert.match(r2.err, /already exists; --overwrite/);
  });

  // --- Run 3: robots block and out-of-scope redirect are failures ------------
  const r3 = await run(`${origin}/docs/other-links`, '--crawl', '--scope', `${origin}/docs/`);
  await check('robots and redirect failures give exit 2', () => {
    assert.equal(r3.code, 2, r3.err);
    assert.match(r3.err, /Disallowed by robots\.txt/);
    assert.match(r3.err, /Redirected out of scope/);
    assert.match(r3.err, /2 failure\(s\)/);
  });

  // --- Run 4: bad flags -----------------------------------------------------
  const r4 = await run(`${origin}/docs/a`, '--depth', 'lots');
  await check('bad numeric flag fails fast', () => {
    assert.equal(r4.code, 1);
    assert.match(r4.err, /--depth needs a whole number/);
  });

  // --- Run 5: Cloudflare-obfuscated email addresses --------------------------
  const r5 = await run(`${origin}/docs/email`);
  await check('Cloudflare-protected emails are decoded', async () => {
    assert.equal(r5.code, 0, r5.err);
    const email = await fs.readFile(path.join(tmp, 'Email.md'), 'utf8');
    assert.match(email, /\[help@example\.com\]\(mailto:help@example\.com\)/);
    assert.match(email, /or sales@example\.com\./);
    assert.ok(!/email protected|cdn-cgi/.test(email), email);
  });

  // --- Run 6: Jekyll/Rouge keeps the language two wrappers above <pre> -------
  const r6 = await run(`${origin}/docs/rouge`);
  await check('language on an outer wrapper reaches the fence', async () => {
    assert.equal(r6.code, 0, r6.err);
    const rouge = await fs.readFile(path.join(tmp, 'Rouge.md'), 'utf8');
    assert.match(rouge, /```python\ndef f\(\):\n {4}pass\n```/);
    // A wrapper shared by several blocks says nothing about any one of them.
    assert.match(rouge, /```\nfirst block\n```/);
    assert.match(rouge, /```\nsecond block\n```/);
  });

  // --- Run 7: Wiki.js keeps the article in an inert template ------------------
  const r7 = await run(`${origin}/wiki/start`, '--crawl');
  await check('Wiki.js contents are clipped and their links crawled', async () => {
    assert.equal(r7.code, 0, r7.err);
    // Short and all links, which would fail the generic container checks.
    const start = await fs.readFile(path.join(tmp, 'Start.md'), 'utf8');
    assert.match(start, /^# Guides\n\n- \[Questions and answers\]/m);
    assert.ok((await ls(tmp)).includes('FAQ.md'), r7.err);
  });
  await check('Wiki.js toc-header headings survive', async () => {
    const faq = await fs.readFile(path.join(tmp, 'FAQ.md'), 'utf8');
    assert.match(faq, /^## Why is the nozzle clogged\?$/m);
    assert.match(faq, /^## How do I level the bed\?$/m);
  });

  // --- Run 8: --assets end to end ----------------------------------------------
  // The CLI refuses images on a loopback host, so give the server a public name.
  const alias = `data:text/javascript,${encodeURIComponent(`const real = globalThis.fetch;
    globalThis.fetch = (url, init) => real(String(url).replace('http://kb.example', '${origin}'), init)
      .then((res) => Object.defineProperty(res, 'url', { value: res.url.replace('${origin}', 'http://kb.example') }));`)}`;
  const assetOut = path.join(tmp, 'cli-assets');
  const r8 = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', alias, CLI, 'http://kb.example/kb/guides/one', '--crawl',
      '--assets', '--tree', '--scope', 'http://kb.example/kb', '--out', assetOut, '--delay', '0']);
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, err }));
  });
  await check('--assets localises HTML-table images and shares repeats', async () => {
    assert.equal(r8.code, 0, r8.err);
    assert.deepEqual(await ls(path.join(assetOut, 'attachments')), ['pic 2.png', 'pic.png']);
    const one = await fs.readFile(path.join(assetOut, 'guides', 'One.md'), 'utf8');
    assert.match(one, /<img src="\.\.\/attachments\/pic\.png">/);
    assert.match(one, /<img src="\.\.\/attachments\/pic%202\.png">/);
    const two = await fs.readFile(path.join(assetOut, 'guides', 'Two.md'), 'utf8');
    assert.match(two, /!\[\[pic\.png\]\]/);
  });

  // --- Leading heading: dropped only when it restates the title ----------------
  await check('first heading is kept when it differs from the title', () => {
    const lead = (title, h1) => clipPage(
      `<html><head><title>${title}</title></head><body><article><h1>${h1}</h1>${LOREM}</article></body></html>`,
      `${origin}/docs/t`,
      { readability: false }, // Readability demotes every <h1>, which hides this check
    ).body.split('\n')[0];
    assert.equal(lead('Release Notes | Site', 'Series 5.2.1'), '# Series 5.2.1');
    assert.equal(lead('Setup on Linux', 'Setup'), '# Setup');
    assert.match(lead('Setup', 'Setup'), /^This is a paragraph/);
    assert.match(lead('Setup | Site 10.2', 'Setup'), /^This is a paragraph/);
    assert.match(lead('Site - Setup', 'Setup'), /^This is a paragraph/);
  });

  // --- Asset guards, called directly to get past the private-host check -------
  const assetDir = path.join(tmp, 'direct-assets');
  const taken = new Set();
  const dl = (p) => downloadAsset(`${origin}${p}`, { dir: assetDir, taken, userAgent: 'smoke', allowPrivateHosts: true });
  await check('image with image/png is stored', async () => assert.deepEqual(await dl('/docs/pic.png'), { name: 'pic.png', wrote: true }));
  await check('text/markdown response is skipped', async () => {
    await assert.rejects(dl('/docs/evil.md'), (e) => e.skip && /not an image/.test(e.message));
  });
  await check('extension follows content type, not the URL', async () => {
    assert.deepEqual(await dl('/docs/tricky.md'), { name: 'tricky.png', wrote: true });
  });
  const direct = await ls(assetDir);
  assert.deepEqual(direct, ['pic.png', 'tricky.png']);

  // --- Asset names, reuse, and images in raw HTML ------------------------------
  await check('a repeated name is numbered before its extension', () => {
    const names = new Set();
    assert.deepEqual([1, 2, 3].map(() => uniqueName('load', names, '.jpg')), ['load.jpg', 'load 2.jpg', 'load 3.jpg']);
    assert.deepEqual([1, 2].map(() => uniqueName('Site 10.2', names)), ['Site 10.2', 'Site 10.2 2']);
  });
  const storeDir = path.join(tmp, 'store');
  const store = createAssetStore({ dir: storeDir, taken: new Set(), userAgent: 'smoke', allowPrivateHosts: true });
  await check('an image URL used on several pages is stored once', async () => {
    const first = await store(`${origin}/docs/pic.png`);
    const [again, fragment, other] = await Promise.all(
      ['/docs/pic.png', '/docs/pic.png#x', '/other/pic.png'].map((p) => store(origin + p)),
    );
    assert.deepEqual([first, again, fragment, other].map((a) => a.name), ['pic.png', 'pic.png', 'pic.png', 'pic 2.png']);
    assert.deepEqual(await ls(storeDir), ['pic 2.png', 'pic.png']);
  });
  await check('images in tables kept as HTML point at local files', () => {
    const { markdown, images } = clipPage(page('Table', `${LOREM}<table><tr><td>
      <img src="/docs/pic.png?a=1&amp;b=2" srcset="/docs/big.png 2x" alt="a > b"><img src="/docs/no.png"></td></tr></table>`), `${origin}/docs/t`,
    { readability: false }); // Readability would unwrap a one-cell table
    const src = `${origin}/docs/pic.png?a=1&b=2`;
    assert.ok(images.includes(src), images.join());
    assert.match(markdown, /<table>/);
    const out = localiseHtmlImages(markdown, (s) => (s === src ? '../attachments/pic%202.png' : undefined));
    assert.match(out, /<img src="\.\.\/attachments\/pic%202\.png" alt="a (>|&gt;) b">/);
    assert.ok(out.includes(`<img src="${origin}/docs/no.png">`), out);
  });

  // --- Maths, with and without Readability -----------------------------------
  const mathml = (tex, attrs = '') => `<math ${attrs}><semantics><mi>GLYPHS</mi><annotation encoding="application/x-tex">${tex}</annotation></semantics></math>`;
  const eqnRow = (cells, tag) => `<tr class="ltx_eqn_row"><td></td>${cells}<td><span class="ltx_tag ltx_tag_equation">(${tag})</span></td></tr>`;
  for (const readability of [true, false]) {
    const clip = (body) => clipPage(page('Maths', `${LOREM}${body}${LOREM}`), `${origin}/docs/m`, { readability }).body;
    const mode = readability ? 'readability' : 'no readability';

    await check(`KaTeX and native MathML become TeX (${mode})`, () => {
      const body = clip(`<p>Katex <span class="katex">${mathml('E=mc^2')}<span>E=mc2</span></span> end.</p>
        <p>Native ${mathml('s_{1}')} end.</p><p>Alt <math alttext="x^{2}"><mi>GLYPHS</mi></math> end.</p>
        <p>Prose <math alttext="x squared"><mi>y</mi></math> end.</p>`);
      assert.match(body, /Katex \$E=mc\^2\$ end\./);
      assert.match(body, /Native \$s_\{1\}\$ end\./);
      assert.match(body, /Alt \$x\^\{2\}\$ end\./);
      assert.match(body, /Prose y end\./);
      assert.ok(!body.includes('GLYPHS'), body);
    });
    await check(`equation tables become tagged display maths (${mode})`, () => {
      const body = clip(`<table class="ltx_equationgroup ltx_eqn_table"><tbody>
        ${eqnRow(`<td>${mathml('a')}</td><td>${mathml('=b%\n+c')}.</td>`, '1')}${eqnRow(`<td>${mathml('d')}</td>`, 'A.2')}</tbody></table>`);
      assert.ok(body.includes('$$\na =b+c. \\tag{1}\n$$\n\n$$\nd \\tag{A.2}\n$$'), body);
    });
    await check(`pipes in table-cell maths do not split the row (${mode})`, () => {
      const body = clip(`<table><thead><tr><th>Name</th><th>Form</th></tr></thead><tbody>
        <tr><td>Norm</td><td>${mathml('|a|+\\|b\\|', 'display="block"')}</td></tr></tbody></table>`);
      assert.ok(body.includes('| Norm | $\\displaystyle \\vert a\\vert +\\Vert b\\Vert $ |'), body);
    });
  }

  // --- <object> figures ------------------------------------------------------
  for (const readability of [true, false]) {
    await check(`image objects become images, others do not (${readability ? 'readability' : 'no readability'})`, () => {
      const { body, images } = clipPage(page('Figures', `${LOREM}
        <figure><object type="image/svg+xml" data="v2/fig.svg" width="530" height="354"></object>
        <figcaption>Figure 1: data from [142] for ${mathml('n')}</figcaption></figure>
        <p>Doc <object type="application/pdf" data="v2/doc.pdf">fallback text</object></p>${LOREM}`), `${origin}/docs/m`, { readability });
      assert.deepEqual(images, [`${origin}/docs/v2/fig.svg`]);
      assert.ok(body.includes(`![Figure 1: data from [142] for n](${origin}/docs/v2/fig.svg)`), body);
      assert.ok(!body.includes('doc.pdf'), body);
    });
  }

  console.log(`\nsmoke: ${passed} checks passed`);
} finally {
  server.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
