// Builds manifest.json from the generated repository itself (git and the working tree), so
// tests read facts, not hopes. Only design references (board texts, design hashes) are static.

import fs from 'node:fs';
import path from 'node:path';
import { git, gitLines, gitZ } from './git.mjs';
import { collator, githubSlug, headingText, posix } from './util.mjs';
import { SYNTHETIC_ROOT } from './synthetic.mjs';
import { EDGE_CASES } from './edge-cases.mjs';
import { DEPLOY_STEP2, GLOSSARY_INSERT, LOCAL_DEV_TYPED } from './content.mjs';
import { LOCAL_USER, STAGED_COMMIT_MESSAGE } from './history.mjs';

const FOLDER_PAGE_FILES = ['readme.md', 'index.md'];
const EXCLUDE_PREFIXES = ['docs/_drafts/'];
const PROTECTED = ['main'];

// ---------------------------------------------------------------------------------------------
// File inspection

function inspectBytes(buf) {
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = buf.toString('utf8', bom ? 3 : 0);
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return {
    text: text.replace(/\r\n/g, '\n'),
    file: {
      bytes: buf.length,
      bom,
      eol: crlf && lf ? 'mixed' : crlf ? 'crlf' : 'lf',
      finalNewline: text.endsWith('\n'),
      lines: text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0),
    },
  };
}

function parseFrontMatter(text) {
  if (!text.startsWith('---\n')) return { fm: null, body: text, fmLines: 0 };
  const end = text.indexOf('\n---\n', 3);
  if (end === -1) return { fm: null, body: text, fmLines: 0 };
  const block = text.slice(4, end);
  const fm = {};
  for (const line of block.split('\n')) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
    else if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1);
    fm[m[1]] = v;
  }
  const body = text.slice(end + 5);
  return { fm, body, fmLines: block.split('\n').length + 2 };
}

function headingsOf(body, lineOffset) {
  const out = [];
  const used = new Set();
  let fence = null;
  body.split('\n').forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      return;
    }
    if (fence) return;
    const h = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const text = headingText(h[2]);
      out.push({ depth: h[1].length, text, slug: githubSlug(text, used), line: lineOffset + i + 1 });
    }
  });
  return out;
}

function describePage(repoDir, rel) {
  const buf = fs.readFileSync(path.join(repoDir, rel));
  const { text, file } = inspectBytes(buf);
  const { fm, body, fmLines } = parseFrontMatter(text);
  const headings = headingsOf(body, fmLines);
  const h1 = headings.find((h) => h.depth === 1);
  let title;
  let titleSource;
  if (fm && typeof fm.title === 'string' && fm.title) {
    title = fm.title;
    titleSource = 'frontmatter';
  } else if (h1) {
    title = h1.text;
    titleSource = 'h1';
  } else {
    title = path.posix.basename(rel).replace(/\.(md|markdown)$/i, '');
    titleSource = 'filename';
  }
  return {
    path: rel,
    title,
    titleSource,
    frontMatter: fm,
    status: fm?.status ?? null,
    draft: fm?.status === 'draft',
    description: fm?.description ?? null,
    owner: fm?.owner ?? null,
    tags: Array.isArray(fm?.tags) ? fm.tags : [],
    lastReviewed: fm?.last_reviewed ?? null,
    headings,
    file,
  };
}

function walk(dir, base, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const abs = path.join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) walk(abs, rel, out);
    else out.push(rel);
  }
  return out;
}

const isMd = (p) => /\.(md|markdown)$/i.test(p);

// ---------------------------------------------------------------------------------------------
// Git state

function parseStatus(repoDir) {
  const entries = gitZ(repoDir, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--find-renames']);
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const conflicted = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e.startsWith('1 ')) {
      const parts = e.split(' ');
      const xy = parts[1];
      const p = parts.slice(8).join(' ');
      if (xy[0] !== '.') staged.push({ path: p, status: xy[0] });
      if (xy[1] !== '.') unstaged.push({ path: p, status: xy[1] });
    } else if (e.startsWith('2 ')) {
      const parts = e.split(' ');
      const xy = parts[1];
      const p = parts.slice(9).join(' ');
      const from = entries[i + 1];
      i += 1;
      if (xy[0] !== '.') staged.push({ path: p, status: xy[0], from });
      if (xy[1] !== '.') unstaged.push({ path: p, status: xy[1] });
    } else if (e.startsWith('u ')) {
      const parts = e.split(' ');
      conflicted.push({ path: parts.slice(10).join(' '), status: 'U', xy: parts[1] });
    } else if (e.startsWith('? ')) {
      untracked.push({ path: e.slice(2), status: 'A', git: '??' });
    }
  }
  const numstat = (args) => {
    const map = new Map();
    const z = gitZ(repoDir, ['diff', '--numstat', '-z', '-M', ...args]);
    for (let i = 0; i < z.length; i += 1) {
      const [plus, minus, p] = z[i].split('\t');
      let key = p;
      if (p === '') {
        key = z[i + 2];
        i += 2;
      }
      map.set(key, { plus: plus === '-' ? null : Number(plus), minus: minus === '-' ? null : Number(minus), binary: plus === '-' });
    }
    return map;
  };
  const cached = numstat(['--cached']);
  const work = numstat([]);
  for (const s of staged) Object.assign(s, cached.get(s.path) ?? {});
  for (const s of unstaged) Object.assign(s, work.get(s.path) ?? {});
  for (const s of untracked) {
    const buf = fs.readFileSync(path.join(repoDir, s.path));
    const binary = buf.includes(0);
    Object.assign(s, binary ? { binary: true, plus: null, minus: null } : { plus: inspectBytes(buf).file.lines, minus: 0, binary: false });
  }
  const withBytes = (s) => {
    const abs = path.join(repoDir, s.path);
    if (fs.existsSync(abs)) s.bytes = fs.statSync(abs).size;
    return s;
  };
  return {
    staged: staged.map(withBytes),
    unstaged: unstaged.map(withBytes),
    untracked: untracked.map(withBytes),
    conflicted,
  };
}

function statusLetters(ws) {
  const m = new Map();
  for (const s of ws.untracked) m.set(s.path, 'A');
  for (const s of ws.unstaged) m.set(s.path, s.status);
  for (const s of ws.staged) if (!m.has(s.path) || s.status === 'R') m.set(s.path, s.status);
  for (const s of ws.conflicted) m.set(s.path, 'U');
  return m;
}

function countConflicts(text) {
  const hunks = [];
  let cur = null;
  let side = null;
  text.replace(/\r\n/g, '\n').split('\n').forEach((line, i) => {
    if (line.startsWith('<<<<<<< ') || line === '<<<<<<<') {
      cur = { line: i + 1, ours: [], theirs: [] };
      side = 'ours';
    } else if (cur && line === '=======') side = 'theirs';
    else if (cur && (line.startsWith('>>>>>>> ') || line === '>>>>>>>')) {
      hunks.push(cur);
      cur = null;
      side = null;
    } else if (cur) cur[side].push(line);
  });
  return hunks;
}

/** 1-based line where `needle` (array of lines) starts in `text`, or null. */
function findLines(text, needle) {
  if (text === undefined || !needle.length) return null;
  const hay = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i + needle.length <= hay.length; i += 1) {
    if (needle.every((l, j) => hay[i + j] === l)) return i + 1;
  }
  return null;
}

/** Read several blobs ("rev:path") with one `git cat-file --batch` call. Missing ones are left out. */
function readBlobs(repoDir, specs) {
  const out = new Map();
  if (!specs.length) return out;
  const buf = git(repoDir, ['cat-file', '--batch'], { input: specs.join('\n') + '\n', raw: true });
  let pos = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(0x0a, pos);
    const header = buf.toString('utf8', pos, nl);
    pos = nl + 1;
    if (header.endsWith(' missing') || header.endsWith(' ambiguous')) continue;
    const size = Number(header.split(' ')[2]);
    out.set(spec, buf.toString('utf8', pos, pos + size));
    pos += size + 1;
  }
  return out;
}

/**
 * Dry-run merge of `theirs` into `ours` with git merge-tree (nothing is changed).
 * `ours` may be a tree when `base` is given.
 */
export function mergePreview(repoDir, ours, theirs, base, titles) {
  const args = ['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages'];
  if (base) args.push(`--merge-base=${base}`);
  // git before 2.45 takes only commits next to --merge-base: wrap a tree in a throwaway commit (nothing references it).
  const oursRev = base && git(repoDir, ['cat-file', '-t', ours]).trim() === 'tree' ? git(repoDir, ['commit-tree', ours, '-m', 'merge preview']).trim() : ours;
  args.push(oursRev, theirs);
  const r = git(repoDir, args, { allowFail: true });
  if (r.status !== 0 && r.status !== 1) throw new Error(`merge-tree failed: ${r.stderr}`);
  const parts = r.stdout.split('\0');
  const tree = parts[0];
  const conflictedPaths = [...new Set(parts.slice(1).filter(Boolean))];
  const numstat = gitZ(repoDir, ['diff', '--numstat', '-z', '--no-renames', ours, tree]);
  const nameStatus = gitZ(repoDir, ['diff', '--name-status', '-z', '--no-renames', ours, tree]);
  const statusOf = new Map();
  for (let i = 0; i + 1 < nameStatus.length; i += 2) statusOf.set(nameStatus[i + 1], nameStatus[i]);
  const clean = [];
  for (const d of numstat) {
    const [plus, minus, p] = d.split('\t');
    if (conflictedPaths.includes(p)) continue;
    clean.push({
      path: p,
      title: titles.get(p) ?? null,
      status: statusOf.get(p) ?? 'M',
      plus: Number(plus),
      minus: Number(minus),
      page: isMd(p) && p.startsWith('docs/'),
    });
  }
  const blobs = readBlobs(repoDir, conflictedPaths.flatMap((p) => [`${tree}:${p}`, `${ours}:${p}`, `${theirs}:${p}`]));
  const conflicts = conflictedPaths.map((p) => {
    const hunks = countConflicts(blobs.get(`${tree}:${p}`) ?? '');
    for (const h of hunks) {
      h.oursLine = findLines(blobs.get(`${ours}:${p}`), h.ours);
      h.theirsLine = findLines(blobs.get(`${theirs}:${p}`), h.theirs);
    }
    return { path: p, title: titles.get(p) ?? null, conflicts: hunks.length, hunks };
  });
  return { clean: !r.status, resultTree: tree, cleanFiles: clean, conflictedFiles: conflicts };
}

// ---------------------------------------------------------------------------------------------
// Tree (FR-TREE rules from REQUIREMENTS.md section 3 and 5)

function buildTree(pageInfo, allFiles, letters, generatedPages) {
  const visible = allFiles.filter(
    (p) => p.startsWith('docs/') && !EXCLUDE_PREFIXES.some((x) => p.startsWith(x)) && !pageInfo.hiddenIgnored.has(p),
  );
  const dirs = new Map(); // dir -> { files: [], dirs: Set }
  const ensure = (d) => {
    if (!dirs.has(d)) dirs.set(d, { files: [], dirs: new Set() });
    return dirs.get(d);
  };
  ensure('docs');
  for (const p of visible) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length - 1; i += 1) {
      ensure(parts.slice(0, i).join('/')).dirs.add(parts.slice(0, i + 1).join('/'));
      ensure(parts.slice(0, i + 1).join('/'));
    }
    ensure(parts.slice(0, -1).join('/')).files.push(p);
  }
  const hasMd = (d) => {
    const n = dirs.get(d);
    return n.files.some(isMd) || [...n.dirs].some(hasMd);
  };
  const folders = [];
  const node = (d) => {
    const n = dirs.get(d);
    const name = path.posix.basename(d);
    const pageFiles = n.files.filter((f) => FOLDER_PAGE_FILES.includes(path.posix.basename(f).toLowerCase()));
    pageFiles.sort((a, b) => FOLDER_PAGE_FILES.indexOf(path.posix.basename(a).toLowerCase()) - FOLDER_PAGE_FILES.indexOf(path.posix.basename(b).toLowerCase()));
    const pageFile = pageFiles[0] ?? null;
    const warnings = [];
    if (pageFiles.length > 1) warnings.push({ code: 'readme-and-index', message: `${pageFiles.map((f) => path.posix.basename(f)).join(' and ')} in one folder; ${path.posix.basename(pageFile)} wins` });
    const parentDir = path.posix.dirname(d);
    if (dirs.has(parentDir) && dirs.get(parentDir).files.some((f) => f.toLowerCase() === `${d}.md`.toLowerCase())) {
      warnings.push({ code: 'page-next-to-folder', message: `${name}.md next to ${name}/` });
    }
    const kind = d === 'docs' ? 'root' : pageFile ? 'folderPage' : hasMd(d) ? 'folder' : 'assetFolder';
    const title = pageFile ? pageInfo.byPath.get(pageFile)?.title ?? name : name;
    const out = { name, path: `${d}/`, kind, title, pageFile, warnings };
    if (kind === 'assetFolder') out.hiddenByDefault = true;
    folders.push({ path: `${d}/`, kind, pageFile, warnings });
    if (d === SYNTHETIC_ROOT) {
      out.children = [];
      out.childrenOmitted = generatedPages;
      return out;
    }
    const children = [];
    for (const f of n.files) {
      if (d !== 'docs' && pageFiles.includes(f)) continue; // folder-page files are never children (REQUIREMENTS section 3)
      const base = path.posix.basename(f);
      if (base.startsWith('.')) continue;
      if (isMd(f)) {
        const info = pageInfo.byPath.get(f);
        const home = d === 'docs' && f === pageFile;
        const c = { name: base, path: f, kind: home ? 'home' : 'page', title: info.title, status: letters.get(f) ?? null };
        if (info.draft) c.draft = true;
        children.push(c);
      } else {
        children.push({ name: base, path: f, kind: 'asset', title: base, status: letters.get(f) ?? null, hiddenByDefault: true });
      }
    }
    for (const sub of n.dirs) children.push(node(sub));
    // Folder status dot: any changed descendant.
    const changed = (c) => !!c.status || (c.children ?? []).some(changed);
    for (const c of children) if (c.children) c.containsChanges = c.children.some(changed);
    // Sort: home first; a .order file lists names first; the rest alphabetical by title.
    const orderPath = `${d}/.order`;
    const order = n.files.includes(orderPath)
      ? fs.readFileSync(path.join(pageInfo.repoDir, orderPath), 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : null;
    const keyName = (c) => c.name.replace(/\.(md|markdown)$/i, '');
    children.sort((a, b) => {
      if (a.kind === 'home') return -1;
      if (b.kind === 'home') return 1;
      if (order) {
        const ia = order.indexOf(keyName(a));
        const ib = order.indexOf(keyName(b));
        if (ia !== -1 || ib !== -1) {
          if (ia === -1) return 1;
          if (ib === -1) return -1;
          if (ia !== ib) return ia - ib;
          return (a.children ? 1 : 0) - (b.children ? 1 : 0);
        }
      }
      return collator.compare(a.title, b.title);
    });
    out.children = children;
    if (order) out.order = { file: orderPath, entries: order };
    return out;
  };
  const root = node('docs');
  return { tree: root.children, folders };
}

// ---------------------------------------------------------------------------------------------

export function buildManifest(ctx) {
  const { dest, repoDir, remoteDir, opts, history, shaByKey, stateCommits, generator } = ctx;
  const keyBySha = new Map([...shaByKey].map(([k, s]) => [s, k]));
  const commitByKey = new Map(history.commits.map((c) => [c.key, c]));
  const headRef = fs.readFileSync(path.join(repoDir, '.git', 'HEAD'), 'utf8').trim();
  const branch = headRef.startsWith('ref: refs/heads/') ? headRef.slice('ref: refs/heads/'.length) : null;

  // Pages on disk (working tree), excluding the synthetic tree.
  const allFiles = walk(repoDir, '', []).map(posix);
  const ignored = new Set(
    gitZ(repoDir, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', 'docs']).map(posix),
  );
  const docsMd = allFiles.filter((p) => p.startsWith('docs/') && isMd(p));
  const byPath = new Map();
  const pages = [];
  const ws = parseStatus(repoDir);
  const letters = statusLetters(ws);
  let generatedPages = 0;
  for (const p of docsMd) {
    if (p.startsWith(`${SYNTHETIC_ROOT}/`)) {
      generatedPages += 1;
      continue;
    }
    const info = describePage(repoDir, p);
    byPath.set(p, info);
    const hidden = ignored.has(p) ? 'gitignore' : EXCLUDE_PREFIXES.some((x) => p.startsWith(x)) ? 'config-exclude' : null;
    const base = path.posix.basename(p).toLowerCase();
    const kind = p === 'docs/README.md' ? 'home' : FOLDER_PAGE_FILES.includes(base) ? 'folderPage' : 'page';
    pages.push({ ...info, kind, hidden, gitStatus: letters.get(p) ?? null });
  }
  const pageInfo = { byPath, hiddenIgnored: ignored, repoDir };
  const { tree, folders } = buildTree(pageInfo, allFiles, letters, generatedPages);
  // A folder-page file that lost against README.md is not shown; its folder carries the warning.
  for (const f of folders) {
    if (!f.warnings.some((w) => w.code === 'readme-and-index')) continue;
    for (const p of pages) {
      if (path.posix.dirname(p.path) + '/' === f.path && p.path !== f.pageFile && FOLDER_PAGE_FILES.includes(path.posix.basename(p.path).toLowerCase())) {
        p.shadowedBy = f.pageFile;
      }
    }
  }
  const titles = new Map(pages.map((p) => [p.path, p.title]));

  // Assets under docs/ and who references them.
  const assets = allFiles
    .filter((p) => p.startsWith('docs/') && !isMd(p) && !path.posix.basename(p).startsWith('.') && !p.startsWith(`${SYNTHETIC_ROOT}/`))
    .map((p) => {
      const referencedBy = pages
        .filter((pg) => {
          const text = fs.readFileSync(path.join(repoDir, pg.path), 'utf8');
          const rel = path.posix.relative(path.posix.dirname(pg.path), p);
          return text.includes(`(${rel})`) || text.includes(`"${rel}"`) || text.includes(`(${rel} `);
        })
        .map((pg) => pg.path);
      return { path: p, bytes: fs.statSync(path.join(repoDir, p)).size, status: letters.get(p) ?? null, referencedBy };
    });

  // Commits (one git call for all of them).
  const commitInfos = (shas) =>
    git(repoDir, ['show', '-s', '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%B%x1e', ...shas])
      .split('\x1e')
      .map((r) => r.replace(/^\n/, ''))
      .filter((r) => r.trim() !== '')
      .map((r) => {
        const [h, parents, an, ae, ad, cn, ce, cd, subject, body] = r.split('\x1f');
        const key = keyBySha.get(h) ?? stateCommits.find((c) => c.sha === h)?.key ?? null;
        return {
          key,
          designSha: key ? commitByKey.get(key)?.designSha ?? null : null,
          sha: h,
          short: h.slice(0, 7),
          subject,
          message: body.replace(/\n+$/, ''),
          parents: parents ? parents.split(' ') : [],
          author: { name: an, email: ae, date: ad },
          committer: { name: cn, email: ce, date: cd },
        };
      });
  const commits = commitInfos([...history.commits.map((c) => shaByKey.get(c.key)), ...stateCommits.map((c) => c.sha)]);
  const commitInfo = (sha) => commits.find((c) => c.sha === sha) ?? commitInfos([sha])[0];

  // Branches and tags (one for-each-ref call).
  const refs = gitLines(repoDir, [
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(authorname)%09%(authordate:iso-strict)%09%(committerdate:iso-strict)%09%(committername)',
    'refs/heads',
    'refs/remotes/origin',
    'refs/tags',
  ]).map((l) => {
    const [ref, sha, type, peeled, upstream, track, author, adate, cdate, committer] = l.split('\t');
    return { ref, sha, type, peeled, upstream, track, author, adate, cdate, committer };
  });
  const track = (t) => ({
    ahead: Number(/ahead (\d+)/.exec(t)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(t)?.[1] ?? 0),
  });
  const design = (sha) => commitByKey.get(keyBySha.get(sha))?.designSha ?? null;
  const localBranches = refs
    .filter((r) => r.ref.startsWith('refs/heads/'))
    .map((r) => {
      const name = r.ref.slice('refs/heads/'.length);
      return {
        name,
        sha: r.sha,
        key: keyBySha.get(r.sha) ?? stateCommits.find((c) => c.sha === r.sha)?.key ?? null,
        designSha: design(r.sha),
        upstream: r.upstream || null,
        ...(r.upstream ? track(r.track) : { ahead: null, behind: null }),
        protected: PROTECTED.includes(name),
        current: name === branch,
        lastCommitDate: r.cdate,
      };
    });
  const remoteBranches = refs
    .filter((r) => r.ref.startsWith('refs/remotes/origin/') && r.ref !== 'refs/remotes/origin/HEAD')
    .map((r) => {
      const name = r.ref.slice('refs/remotes/'.length);
      return {
        name,
        sha: r.sha,
        key: keyBySha.get(r.sha) ?? null,
        designSha: design(r.sha),
        author: r.author,
        date: r.adate,
        committer: r.committer,
        committerDate: r.cdate,
        hasLocalBranch: localBranches.some((b) => `origin/${b.name}` === name),
      };
    });
  const tags = refs
    .filter((r) => r.ref.startsWith('refs/tags/'))
    .map((r) => {
      const target = r.type === 'tag' ? r.peeled : r.sha;
      return { name: r.ref.slice('refs/tags/'.length), annotated: r.type === 'tag', sha: target, key: keyBySha.get(target) ?? null, designSha: design(target) };
    });
  const current = localBranches.find((b) => b.current);
  const head = current ? current.sha : git(repoDir, ['rev-parse', 'HEAD']).trim();

  // Page history following renames (History board), one git call per page.
  const pageHistory = (p) => {
    const out = [];
    for (const l of gitLines(repoDir, ['log', '--follow', '--format=@%H', '--name-status', '-M', 'HEAD', '--', p])) {
      if (l.startsWith('@')) {
        const ci = commitInfo(l.slice(1));
        out.push({ sha: ci.sha, short: ci.short, key: ci.key, designSha: ci.designSha, subject: ci.subject, author: ci.author.name, date: ci.author.date, renamedFrom: null });
      } else if (/^R\d*\t/.test(l) && out.length) {
        out[out.length - 1].renamedFrom = l.split('\t')[1];
      }
    }
    return out;
  };
  const historyPaths = ['docs/guides/deploy.md', 'docs/guides/local-development.md'].filter((p) => byPath.has(p));

  // Merge scenario (MergeStart / Merge boards).
  const inMerge = fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD'));
  const mergeFrom = 'main';
  const mergeBase = git(repoDir, ['merge-base', 'HEAD', mergeFrom]).trim();
  const fromSha = localBranches.find((b) => b.name === mergeFrom).sha;
  const merge = {
    from: mergeFrom,
    into: branch,
    fromSha,
    fromDesignSha: commitByKey.get(keyBySha.get(fromSha))?.designSha ?? null,
    mergeBase,
    mergeBaseDesignSha: commitByKey.get(keyBySha.get(mergeBase))?.designSha ?? null,
    commitsToMerge: gitLines(repoDir, ['rev-list', `HEAD..${mergeFrom}`]).length,
    designExpectation: {
      cleanPages: ['Backend services', 'Incident response', 'Database failover'],
      conflictedPages: [
        { title: 'Deploy to production', path: 'docs/guides/deploy.md', conflicts: 2 },
        { title: 'Glossary', path: 'docs/glossary.md', conflicts: 1 },
      ],
      deployConflict1: {
        note: 'Intro and warning. git also puts the new Pipeline section (mine only) into this hunk, because it directly follows the changed warning; the Merge board folds it as "Lines 1-33 · conflict 1".',
        mineStartsWith: 'This guide walks through shipping a release of the platform, from a',
        theirsStartsWith: 'This guide walks through shipping a release. It takes about 30',
      },
      deployConflict2: { mine: [DEPLOY_STEP2.mine], theirs: [DEPLOY_STEP2.theirs], mineLine: 43 },
      glossaryConflict: { mine: GLOSSARY_INSERT.mine, theirs: GLOSSARY_INSERT.theirs },
      mergeMessage: `Merge branch ${mergeFrom} into ${branch}`,
      precondition: `The Merge board shows the merge after the staged changes were committed as "${STAGED_COMMIT_MESSAGE}" (--state merge-ready or merging). Merging at the default state gives the same pages, but only 1 conflict in deploy.md (the warning), because HEAD has not changed the intro or step 2 yet.`,
    },
  };
  if (inMerge) {
    merge.inProgress = {
      mergeHead: git(repoDir, ['rev-parse', 'MERGE_HEAD']).trim(),
      conflictedFiles: [...new Set(ws.conflicted.map((c) => c.path))].map((p) => {
        const hunks = countConflicts(fs.readFileSync(path.join(repoDir, p), 'utf8'));
        const stages = readBlobs(repoDir, [`:2:${p}`, `:3:${p}`]);
        for (const h of hunks) {
          h.oursLine = findLines(stages.get(`:2:${p}`), h.ours);
          h.theirsLine = findLines(stages.get(`:3:${p}`), h.theirs);
        }
        return { path: p, title: titles.get(p) ?? null, conflicts: hunks.length, hunks };
      }),
      stagedCleanFiles: ws.staged.map((s) => ({ path: s.path, status: s.status, plus: s.plus, minus: s.minus })),
    };
  } else {
    merge.atHead = mergePreview(repoDir, 'HEAD', mergeFrom, null, titles);
    if (ws.staged.length) {
      // The design flow: commit the staged changes ("Commit 2 files"), then merge main.
      const indexTree = git(repoDir, ['write-tree']).trim();
      merge.afterCommittingStaged = {
        note: `Result of merging ${mergeFrom} after committing the staged changes as "${STAGED_COMMIT_MESSAGE}" (what --state merge-ready does). This is the state the Merge board shows.`,
        ...mergePreview(repoDir, indexTree, mergeFrom, mergeBase, titles),
      };
    }
  }

  // Markdown counts per top-level folder (Setup board).
  const mdCounts = {};
  for (const p of allFiles) {
    if (!isMd(p) || ignored.has(p)) continue;
    const top = p.includes('/') ? p.split('/')[0] + '/' : '/';
    mdCounts[top] = (mdCounts[top] ?? 0) + 1;
  }
  mdCounts['(repo root, total)'] = Object.values(mdCounts).reduce((a, b) => a + b, 0);

  const changedPages = new Set(
    [...ws.staged, ...ws.unstaged, ...ws.untracked, ...ws.conflicted].filter((s) => isMd(s.path) && s.path.startsWith('docs/')).map((s) => s.path),
  );
  const changeCount = new Set([...ws.staged, ...ws.unstaged, ...ws.untracked, ...ws.conflicted].map((s) => s.path)).size;

  const deploy = byPath.get('docs/guides/deploy.md');
  const rel = (p) => posix(path.relative(dest, p));
  return {
    generator,
    schemaVersion: 1,
    options: opts,
    layout: {
      root: posix(dest),
      repo: posix(repoDir),
      remote: posix(remoteDir),
      repoRelative: rel(repoDir),
      remoteRelative: rel(remoteDir),
      remoteUrl: posix(remoteDir),
    },
    repository: {
      name: 'acme/platform',
      docsRoot: 'docs',
      config: '.gitedit/config.yml',
      agentsFile: 'AGENTS.md',
      user: { name: LOCAL_USER.name, email: LOCAL_USER.email },
      head,
      branch,
      inMerge,
    },
    statusBar: {
      branch,
      ahead: current?.ahead ?? null,
      behind: current?.behind ?? null,
      fetchedAt: fs.existsSync(path.join(repoDir, '.git', 'FETCH_HEAD')) ? fs.statSync(path.join(repoDir, '.git', 'FETCH_HEAD')).mtime.toISOString() : null,
      page: deploy ? { path: deploy.path, eol: deploy.file.eol.toUpperCase(), encoding: deploy.file.bom ? 'UTF-8 with BOM' : 'UTF-8' } : null,
    },
    branches: { local: localBranches, remote: remoteBranches },
    tags,
    commits,
    pageHistory: Object.fromEntries(historyPaths.map((p) => [p, pageHistory(p)])),
    workingTree: {
      ...ws,
      summary: {
        changes: changeCount,
        pages: changedPages.size,
        treeFooter: `${changeCount} changes in ${changedPages.size} pages, not committed`,
      },
      stashes: gitLines(repoDir, ['stash', 'list', '--format=%H%x09%gs']).map((l) => {
        const [sha, subject] = l.split('\t');
        return { sha, subject };
      }),
      editsToType: [
        {
          path: 'docs/guides/local-development.md',
          title: 'Local development',
          note: 'An edit for tests to type in the editor: replace `find` with `replace` (the editor writes it to the file as it is typed, D-36).',
          find: LOCAL_DEV_TYPED.find,
          replace: LOCAL_DEV_TYPED.replace.join('\n'),
          plus: LOCAL_DEV_TYPED.replace.length,
          minus: 1,
        },
      ],
    },
    merge,
    pages: pages.sort((a, b) => collator.compare(a.path, b.path)),
    tree,
    folders: folders.filter((f) => f.path !== 'docs/').sort((a, b) => collator.compare(a.path, b.path)),
    assets,
    markdownCounts: mdCounts,
    generated: opts.pages > 0 ? { root: `${SYNTHETIC_ROOT}/`, pages: generatedPages, commitKey: 'generated' } : null,
    edgeCases: opts.edgeCases ? EDGE_CASES : null,
  };
}
