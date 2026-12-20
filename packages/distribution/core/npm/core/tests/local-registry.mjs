/**
 * 测试用的最小 HTTP npm registry（只实现 lan package 测试需要的读接口）。
 *
 * 为什么不用 `--registry file:...`：npm 10 的 pacote 只接受 http(s) registry；
 * 为什么不用 verdaccio：避免给每个单测装一个几十 MB 的 registry 依赖。
 *
 * 支持：
 * - `GET /<pkg>`：返回 metadata JSON（versions / dist-tags / dist.tarball）
 * - `GET /<pkg>/-/<file>.tgz`：返回 tarball
 * - `PUT /<pkg>`：接收 `npm publish`（可选，供发布顺序测试用）；
 *   正文是 jsonl 形式的 `{_id, name, "dist-tags": {latest: v}, versions: {...}, _attachments: {...}}`
 * - `GET /-/ping`：探活
 *
 * 端口随机（listen 0），地址通过 `registry.url` 给出。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} storageDir  metadata 与 tarball 落盘目录
 * @returns {Promise<{ url: string, close: () => Promise<void>, packages: () => string[] }>}
 */
export function startLocalRegistry(storageDir) {
  const packagesRoot = path.join(storageDir, 'packages');
  fs.mkdirSync(packagesRoot, { recursive: true });

  /** 把 `<name>` 映射成存储目录名（scope 包用 `@scope__name`）。 */
  const packageDir = (name) => path.join(packagesRoot, name.replace('/', '__'));

  let base = '';
  const registry = http.createServer((request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      if (pathname === '/-/ping') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      // npm 的 auth 探测（`/-/whoami`、`/-/npm/v1/user` 等）：本地 registry 不校验身份，
      // 但必须回 200，否则 publish 会以 ENEEDAUTH 提前中止。
      if (pathname.startsWith('/-/')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ username: 'test', ok: true }));
        return;
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        // tarball：/<pkg>/-/<file>.tgz（scoped: /@scope%2fname/-/file.tgz）
        const tarballMatch = pathname.match(/^\/(.+?)\/-\/([^/]+\.tgz)$/);
        if (tarballMatch) {
          const file = path.join(packageDir(tarballMatch[1]), path.basename(tarballMatch[2]));
          if (!fs.existsSync(file)) {
            response.writeHead(404, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: 'not_found', reason: 'tarball not found' }));
            return;
          }
          const data = fs.readFileSync(file);
          response.writeHead(200, { 'content-type': 'application/octet-stream' });
          response.end(data);
          return;
        }
        // metadata：/<pkg>（可带 @scope%2fname）
        const metadataFile = path.join(packageDir(pathname.replace(/^\//, '')), 'metadata.json');
        if (!fs.existsSync(metadataFile)) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'not_found', reason: 'package not found' }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(fs.readFileSync(metadataFile));
        return;
      }
      if (request.method === 'PUT') {
        // npm publish 的 jsonl body：每行一个 JSON，最后一行是 `_attachments` 元数据。
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
          try {
            const lines = Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean);
            const docs = lines.map((line) => JSON.parse(line));
            const name = docs[0].name;
            const dir = packageDir(name);
            fs.mkdirSync(dir, { recursive: true });
            let existing = { name, 'dist-tags': {}, versions: {} };
            const metadataFile = path.join(dir, 'metadata.json');
            if (fs.existsSync(metadataFile)) {
              existing = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
            }
            const versions = { ...(existing.versions ?? {}) };
            const distTags = { ...(existing['dist-tags'] ?? {}) };
            for (const doc of docs) {
              if (doc.versions) {
                for (const [version, entry] of Object.entries(doc.versions)) {
                  versions[version] = entry;
                }
              }
              if (doc['dist-tags']) {
                Object.assign(distTags, doc['dist-tags']);
              }
              if (doc._attachments) {
                for (const [key, attachment] of Object.entries(doc._attachments)) {
                  const file = path.join(dir, path.basename(key));
                  fs.writeFileSync(file, Buffer.from(attachment.data, 'base64'));
                  const version = Object.keys(doc.versions ?? {})[0];
                  const entry = versions[version];
                  const tarballName = path.basename(key);
                  if (entry) {
                    entry.dist = {
                      ...(entry.dist ?? {}),
                      tarball: `${base}/${name}/-/${tarballName}`,
                    };
                    continue;
                  }
                  // npm 可能把 `_attachments` 单独发一行：从文件名回推版本。
                  const match = tarballName.match(/-(\d+\.\d+\.\d+[^/]*)\.tgz$/);
                  if (match && versions[match[1]]) {
                    versions[match[1]].dist = {
                      ...(versions[match[1]].dist ?? {}),
                      tarball: `${base}/${name}/-/${tarballName}`,
                    };
                  }
                }
              }
            }
            fs.writeFileSync(
              metadataFile,
              JSON.stringify({ name, 'dist-tags': distTags, versions }, null, 2),
            );
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ ok: true }));
          } catch (error) {
            response.writeHead(500, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: error.message }));
          }
        });
        return;
      }
      response.writeHead(405, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'method_not_allowed' }));
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: String(error) }));
    }
  });
  // 记录请求（调试用；断言不依赖它，但出问题时能快速定位是哪一步没回）。
  registry.on('request', (request) => {
    if (process.env.LANIA_TEST_REGISTRY_LOG) {
      console.error(`[registry] ${request.method} ${request.url}`);
    }
  });

  return new Promise((resolve, reject) => {
    registry.on('error', reject);
    registry.listen(0, '127.0.0.1', () => {
      const address = registry.address();
      base = `http://127.0.0.1:${address.port}`;
      resolve({
        url: `${base}/`,
        packages: () =>
          fs
            .readdirSync(packagesRoot)
            .filter((entry) => fs.existsSync(path.join(packagesRoot, entry, 'metadata.json')))
            .map((entry) => {
              const meta = JSON.parse(
                fs.readFileSync(path.join(packagesRoot, entry, 'metadata.json'), 'utf8'),
              );
              return meta.name;
            }),
        close: () => new Promise((done) => registry.close(() => done())),
      });
    });
  });
}

// （旧实现里的 `versionOf` 已删除：`_attachments` 行不带 `versions`，改为从文件名回推版本。）
