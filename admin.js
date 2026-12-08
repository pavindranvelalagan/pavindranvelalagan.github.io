const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PORT = 3000;
const HOST = '127.0.0.1';
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const WORKSPACE_DIR = __dirname;
const BLOGS_DATA_PATH = path.join(WORKSPACE_DIR, 'blogs-data.js');
const THOUGHTS_DATA_PATH = path.join(WORKSPACE_DIR, 'thoughts-data.js');
const BLOG_DIR = path.join(WORKSPACE_DIR, 'blog');
const IMAGES_DIR = path.join(WORKSPACE_DIR, 'docs', 'images');

// Ensure necessary directories exist
if (!fs.existsSync(BLOG_DIR)) {
  fs.mkdirSync(BLOG_DIR, { recursive: true });
}
if (!fs.existsSync(IMAGES_DIR)) {
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
}

// Sandbox reader for blogs-data.js using Node vm
function readBlogsData() {
  try {
    const fileContent = fs.readFileSync(BLOGS_DATA_PATH, 'utf8');
    const sandbox = {};
    vm.createContext(sandbox);
    const varContent = fileContent.replace('const BLOGS_DATA', 'var BLOGS_DATA');
    vm.runInContext(varContent, sandbox);
    if (!Array.isArray(sandbox.BLOGS_DATA)) {
      throw new Error('BLOGS_DATA must be an array');
    }
    return sandbox.BLOGS_DATA;
  } catch (error) {
    throw new Error(`Cannot read blogs-data.js. No blog changes were saved. Repair the data file before trying again. (${error.message})`);
  }
}

// Blog IDs become folder names, so only allow plain slugs (no "..", slashes, etc.)
function isValidSlug(id) {
  return typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
}

// Writer for blogs-data.js
function saveBlogsData(blogs) {
  const content = `// Auto-generated BLOGS_DATA with both filePath and CORS local fallback content
const BLOGS_DATA = ${JSON.stringify(blogs, null, 2)};
`;
  fs.writeFileSync(BLOGS_DATA_PATH, content, 'utf8');
}

// Sandbox reader for thoughts-data.js using Node vm
function readThoughtsData() {
  try {
    if (!fs.existsSync(THOUGHTS_DATA_PATH)) {
      return [];
    }
    const fileContent = fs.readFileSync(THOUGHTS_DATA_PATH, 'utf8');
    const sandbox = {};
    vm.createContext(sandbox);
    const varContent = fileContent.replace('const THOUGHTS_DATA', 'var THOUGHTS_DATA');
    vm.runInContext(varContent, sandbox);
    return sandbox.THOUGHTS_DATA || [];
  } catch (error) {
    console.error("Error reading thoughts-data.js in VM:", error);
    return [];
  }
}

// Writer for thoughts-data.js
function saveThoughtsData(thoughts) {
  const content = `// Auto-generated THOUGHTS_DATA
const THOUGHTS_DATA = ${JSON.stringify(thoughts, null, 2)};
`;
  fs.writeFileSync(THOUGHTS_DATA_PATH, content, 'utf8');
}

// Native boundary-based multipart form parser
function parseMultipart(bodyBuffer, boundary) {
  const parts = [];
  let start = 0;
  const boundaryBytes = Buffer.from('--' + boundary);

  while (true) {
    const idx = bodyBuffer.indexOf(boundaryBytes, start);
    if (idx === -1) break;

    const nextIdx = bodyBuffer.indexOf(boundaryBytes, idx + boundaryBytes.length);
    if (nextIdx === -1) break;

    const partBuffer = bodyBuffer.subarray(idx + boundaryBytes.length + 2, nextIdx - 2);
    const headerEndIdx = partBuffer.indexOf('\r\n\r\n');

    if (headerEndIdx !== -1) {
      const headerStr = partBuffer.subarray(0, headerEndIdx).toString('utf8');
      const body = partBuffer.subarray(headerEndIdx + 4);

      const nameMatch = headerStr.match(/name="([^"]+)"/);
      const filenameMatch = headerStr.match(/filename="([^"]+)"/);
      const contentTypeMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);

      if (nameMatch) {
        parts.push({
          name: nameMatch[1],
          filename: filenameMatch ? filenameMatch[1] : null,
          contentType: contentTypeMatch ? contentTypeMatch[1] : null,
          data: body
        });
      }
    }
    start = nextIdx;
  }
  return parts;
}

// Simple request body reader
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => resolve(Buffer.concat(body)));
    req.on('error', err => reject(err));
  });
}

// Start Server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // Only serve the local dashboard itself: reject other websites (cross-origin
  // requests) and DNS-rebinding attempts (unexpected Host header).
  const origin = req.headers.origin;
  if (!ALLOWED_HOSTS.has(req.headers.host) || (origin && !ALLOWED_ORIGINS.has(origin))) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  // Dashboard Static HTML endpoint
  if (pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(getDashboardHTML());
    return;
  }

  // API GET all blogs
  if (pathname === '/api/blogs' && req.method === 'GET') {
    try {
      const blogs = readBlogsData();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(blogs));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  // API POST save/update blog
  if (pathname === '/api/blogs' && req.method === 'POST') {
    try {
      const bodyBuffer = await readBody(req);
      const data = JSON.parse(bodyBuffer.toString('utf8'));

      if (!data.title) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Title is required" }));
        return;
      }

      // Validate the collection before creating or overwriting any blog files.
      const blogs = readBlogsData();

      // Generate slug ID if new or use existing
      let blogId = data.id;
      if (data.isNew || !blogId) {
        blogId = data.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-|-$)/g, '');
        
        // Ensure uniqueness for new ID
        let finalId = blogId;
        let count = 1;
        while (blogs.some(b => b.id === finalId)) {
          finalId = `${blogId}-${count}`;
          count++;
        }
        blogId = finalId;
      }

      if (!isValidSlug(blogId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Invalid blog ID" }));
        return;
      }

      const specificBlogDir = path.join(BLOG_DIR, blogId);
      if (!fs.existsSync(specificBlogDir)) {
        fs.mkdirSync(specificBlogDir, { recursive: true });
      }

      // Compile Markdown paths & fallbacks
      const blogObj = {
        id: blogId,
        title: data.title,
        date: data.date || new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
        series: data.series || 'Generic',
        keywords: Array.isArray(data.keywords) ? data.keywords : [],
        thumbnail: data.thumbnail || 'https://images.unsplash.com/photo-1600132806370-bf17e65e942f?w=600&q=80',
        excerpt: data.excerpt || '',
        references: Array.isArray(data.references) ? data.references : [],
      };

      if (data.youtubeId) {
        blogObj.youtubeId = data.youtubeId;
      }

      if (data.type === 'double') {
        const fileV1 = `blog/${blogId}/version-1.md`;
        const fileV2 = `blog/${blogId}/version-2.md`;
        fs.writeFileSync(path.join(specificBlogDir, 'version-1.md'), data.contentV1 || '', 'utf8');
        fs.writeFileSync(path.join(specificBlogDir, 'version-2.md'), data.contentV2 || '', 'utf8');

        blogObj.filePathV1 = fileV1;
        blogObj.filePathV2 = fileV2;
        blogObj.contentV1 = data.contentV1 || '';
        blogObj.contentV2 = data.contentV2 || '';
        blogObj.v1Name = data.v1Name || 'Intermediate';
        blogObj.v2Name = data.v2Name || 'Beginner';
      } else {
        const fileSingle = `blog/${blogId}/content.md`;
        fs.writeFileSync(path.join(specificBlogDir, 'content.md'), data.content || '', 'utf8');

        blogObj.filePath = fileSingle;
        blogObj.content = data.content || '';
      }

      // Save to blogs-data.js
      const existingIndex = blogs.findIndex(b => b.id === blogId);
      if (existingIndex !== -1) {
        // Keep any other custom props, replace updated ones
        blogs[existingIndex] = { ...blogs[existingIndex], ...blogObj };
      } else {
        // Prepend new blogs to show at the top
        blogs.unshift(blogObj);
      }
      saveBlogsData(blogs);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, blog: blogObj }));
    } catch (error) {
      console.error("Error saving blog:", error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  // API DELETE blog
  if (pathname.startsWith('/api/blogs/') && req.method === 'DELETE') {
    try {
      const blogId = pathname.substring('/api/blogs/'.length);
      if (!blogId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Blog ID is required" }));
        return;
      }
      if (!isValidSlug(blogId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Invalid blog ID" }));
        return;
      }

      let blogs = readBlogsData();
      const blogExists = blogs.some(b => b.id === blogId);
      if (!blogExists) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Blog not found" }));
        return;
      }

      // Filter out
      blogs = blogs.filter(b => b.id !== blogId);
      saveBlogsData(blogs);

      // Clean up local directories (blog markdown and images)
      const specificBlogDir = path.join(BLOG_DIR, blogId);
      if (fs.existsSync(specificBlogDir)) {
        fs.rmSync(specificBlogDir, { recursive: true, force: true });
      }
      const specificImgDir = path.join(IMAGES_DIR, blogId);
      if (fs.existsSync(specificImgDir)) {
        fs.rmSync(specificImgDir, { recursive: true, force: true });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    } catch (error) {
      console.error("Error deleting blog:", error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  // API POST file upload inside docs/images/<blog-id>/
  if (pathname === '/api/upload' && req.method === 'POST') {
    try {
      const contentType = req.headers['content-type'];
      const blogId = req.headers['x-blog-id'];

      if (!contentType || !contentType.includes('boundary=')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Multipart boundary is required" }));
        return;
      }

      if (!blogId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Blog ID (slug) is required in x-blog-id header" }));
        return;
      }
      if (!isValidSlug(blogId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Invalid blog ID" }));
        return;
      }

      const boundary = contentType.split('boundary=')[1].trim();
      const bodyBuffer = await readBody(req);
      const parts = parseMultipart(bodyBuffer, boundary);
      
      const filePart = parts.find(p => p.filename);
      if (!filePart) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "No file uploaded" }));
        return;
      }

      // Safe filename cleaning
      const originalName = filePart.filename;
      const fileExt = path.extname(originalName).toLowerCase();
      const baseName = path.basename(originalName, fileExt)
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .toLowerCase();
      const cleanFilename = `${baseName}${fileExt}`;

      // Create target directories
      const specificImgDir = path.join(BLOG_DIR, blogId, 'images');
      if (!fs.existsSync(specificImgDir)) {
        fs.mkdirSync(specificImgDir, { recursive: true });
      }

      const targetPath = path.join(specificImgDir, cleanFilename);
      fs.writeFileSync(targetPath, filePart.data);

      const webRelativePath = `blog/${blogId}/images/${cleanFilename}`;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, filePath: webRelativePath }));
    } catch (error) {
      console.error("Error uploading file:", error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  // API GET all thoughts
  if (pathname === '/api/thoughts' && req.method === 'GET') {
    const thoughts = readThoughtsData();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(thoughts));
    return;
  }

  // API POST save/update thought
  if (pathname === '/api/thoughts' && req.method === 'POST') {
    try {
      const bodyBuffer = await readBody(req);
      const data = JSON.parse(bodyBuffer.toString('utf8'));

      if (!data.text) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Text is required" }));
        return;
      }

      let thoughtId = data.id;
      if (data.isNew || !thoughtId) {
        thoughtId = 'thought-' + Date.now();
      }

      const thoughtObj = {
        id: thoughtId,
        text: data.text,
        color: data.color || '#fff475',
        date: data.date || new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
      };

      let thoughts = readThoughtsData();
      const existingIndex = thoughts.findIndex(t => t.id === thoughtId);
      if (existingIndex !== -1) {
        thoughts[existingIndex] = { ...thoughts[existingIndex], ...thoughtObj };
      } else {
        thoughts.unshift(thoughtObj);
      }
      saveThoughtsData(thoughts);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, thought: thoughtObj }));
    } catch (error) {
      console.error("Error saving thought:", error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  // API DELETE thought
  if (pathname.startsWith('/api/thoughts/') && req.method === 'DELETE') {
    try {
      const thoughtId = pathname.substring('/api/thoughts/'.length);
      if (!thoughtId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Thought ID is required" }));
        return;
      }

      let thoughts = readThoughtsData();
      const thoughtExists = thoughts.some(t => t.id === thoughtId);
      if (!thoughtExists) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Thought not found" }));
        return;
      }

      thoughts = thoughts.filter(t => t.id !== thoughtId);
      saveThoughtsData(thoughts);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    } catch (error) {
      console.error("Error deleting thought:", error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  // Not Found fallback
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

// Port listener
server.listen(PORT, HOST, () => {
  console.log(`\n======================================================`);
  console.log(`🚀 Offline Portfolio CMS Dashboard is running!`);
  console.log(`👉 Open: http://localhost:${PORT} in your web browser`);
  console.log(`🔒 Strictly Local: only reachable from this machine`);
  console.log(`======================================================\n`);
});

// HTML layout content template
function getDashboardHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pavindran's Blog Manager</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;600&family=Outfit:wght@300;400;500;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #0b0b0c;
      --bg-card: #131315;
      --bg-input: #1b1b1e;
      --border: #27272a;
      --border-focus: #3f3f46;
      --text: #f4f4f5;
      --text-muted: #a1a1aa;
      --text-subtle: #71717a;
      --accent: #3b82f6;
      --accent-glow: rgba(59, 130, 246, 0.15);
      --accent-hover: #2563eb;
      --danger: #ef4444;
      --danger-hover: #dc2626;
      --success: #10b981;
    }

    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: 'Outfit', sans-serif;
      line-height: 1.6;
      padding-bottom: 80px;
      overflow-x: hidden;
    }

    code, pre, .mono {
      font-family: 'JetBrains Mono', monospace;
    }

    .container {
      max-width: 1200px;
      margin: 0 auto;
      padding: 40px 24px;
    }

    /* HEADER */
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 40px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 24px;
    }

    .logo {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .logo-avatar {
      width: 48px;
      height: 48px;
      border-radius: 8px;
      border: 1px solid var(--border);
      object-fit: cover;
    }

    .logo-text h1 {
      font-size: 1.5rem;
      font-weight: 600;
      letter-spacing: -0.02em;
    }

    .logo-text p {
      font-size: 0.8rem;
      color: var(--text-muted);
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 10px 20px;
      border-radius: 8px;
      font-weight: 500;
      font-size: 0.9rem;
      cursor: pointer;
      transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
      border: 1px solid transparent;
      text-decoration: none;
      font-family: 'Outfit', sans-serif;
    }

    .btn-primary {
      background: var(--accent);
      color: #fff;
    }
    .btn-primary:hover {
      background: var(--accent-hover);
      box-shadow: 0 0 16px var(--accent-glow);
    }

    .btn-secondary {
      background: var(--bg-card);
      color: var(--text);
      border-color: var(--border);
    }
    .btn-secondary:hover {
      background: var(--bg-input);
      border-color: var(--border-focus);
    }

    .btn-danger {
      background: rgba(239, 68, 68, 0.1);
      color: var(--danger);
      border-color: rgba(239, 68, 68, 0.2);
    }
    .btn-danger:hover {
      background: var(--danger);
      color: #fff;
    }

    /* DASHBOARD GRID */
    .dashboard-view {
      animation: fadeIn 0.25s ease-out;
    }

    .blogs-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
      gap: 24px;
      margin-top: 24px;
    }

    .blog-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      height: 100%;
      transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
    }

    .blog-card:hover {
      transform: translateY(-4px);
      border-color: var(--border-focus);
      box-shadow: 0 10px 25px rgba(0, 0, 0, 0.3);
    }

    .card-thumb {
      width: 100%;
      height: 180px;
      object-fit: cover;
      border-bottom: 1px solid var(--border);
      background: #1f1f23;
    }

    .card-body {
      padding: 24px;
      display: flex;
      flex-direction: column;
      flex-grow: 1;
    }

    .card-meta {
      display: flex;
      justify-content: space-between;
      font-size: 0.75rem;
      color: var(--text-subtle);
      margin-bottom: 12px;
    }

    .card-title {
      font-size: 1.15rem;
      font-weight: 600;
      line-height: 1.4;
      margin-bottom: 10px;
      color: var(--text);
    }

    .card-excerpt {
      font-size: 0.85rem;
      color: var(--text-muted);
      margin-bottom: 20px;
      line-height: 1.5;
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
      flex-grow: 1;
    }

    .card-tags {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 20px;
    }

    .card-tag {
      font-size: 0.7rem;
      padding: 2px 8px;
      border-radius: 4px;
      background: var(--bg-input);
      border: 1px solid var(--border);
      color: var(--text-muted);
      font-family: 'JetBrains Mono', monospace;
    }

    .card-actions {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      border-top: 1px solid var(--border);
      padding-top: 16px;
      margin-top: auto;
    }

    /* EMPTY STATE */
    .empty-state {
      text-align: center;
      padding: 80px 24px;
      background: var(--bg-card);
      border: 1px dashed var(--border);
      border-radius: 12px;
      margin-top: 24px;
    }

    .empty-state h3 {
      font-size: 1.25rem;
      margin-bottom: 8px;
    }

    .empty-state p {
      color: var(--text-muted);
      font-size: 0.9rem;
      margin-bottom: 24px;
    }

    /* EDITOR FORM */
    .editor-view {
      display: none;
      animation: fadeIn 0.25s ease-out;
    }

    .editor-layout {
      display: grid;
      grid-template-columns: 3fr 2fr;
      gap: 32px;
      margin-top: 24px;
    }

    .form-panel {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 32px;
    }

    .form-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 28px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
    }

    .form-header h2 {
      font-size: 1.35rem;
      font-weight: 600;
    }

    .form-group {
      margin-bottom: 20px;
    }

    .form-group label {
      display: block;
      font-size: 0.88rem;
      font-weight: 500;
      color: var(--text-muted);
      margin-bottom: 8px;
    }

    .form-group input,
    .form-group textarea,
    .form-group select {
      width: 100%;
      background: var(--bg-input);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 16px;
      color: var(--text);
      font-family: inherit;
      font-size: 0.92rem;
      transition: all 0.2s;
    }

    .form-group input:focus,
    .form-group textarea:focus,
    .form-group select:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.15);
    }

    .form-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 20px;
    }

    /* REFERENCE MANAGER */
    .refs-container {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      background: rgba(0, 0, 0, 0.15);
    }

    .ref-row {
      display: grid;
      grid-template-columns: 2fr 3fr auto;
      gap: 12px;
      align-items: center;
      margin-bottom: 10px;
    }

    .ref-row:last-child {
      margin-bottom: 0;
    }

    /* TAB CONTROL FOR DOUBLE-VERSION CONTENT */
    .content-tabs {
      display: flex;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
      gap: 4px;
    }

    .content-tab {
      background: none;
      border: none;
      color: var(--text-subtle);
      padding: 8px 16px;
      font-weight: 500;
      cursor: pointer;
      font-family: inherit;
      border-bottom: 2px solid transparent;
      transition: all 0.2s;
    }

    .content-tab:hover {
      color: var(--text);
    }

    .content-tab.active {
      color: var(--accent);
      border-bottom-color: var(--accent);
    }

    .editor-textarea {
      font-family: 'JetBrains Mono', monospace;
      font-size: 0.88rem;
      line-height: 1.6;
      min-height: 400px;
      resize: vertical;
    }

    /* RIGHT PANEL: PREVIEW & UPLOADER */
    .side-panel {
      display: flex;
      flex-direction: column;
      gap: 24px;
    }

    .side-box {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px;
    }

    .side-box h3 {
      font-size: 1rem;
      font-weight: 600;
      margin-bottom: 16px;
      display: flex;
      align-items: center;
      gap: 8px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 10px;
    }

    /* DRAG DROP ZONE */
    .upload-zone {
      border: 2px dashed var(--border);
      border-radius: 8px;
      padding: 24px 16px;
      text-align: center;
      cursor: pointer;
      transition: all 0.2s;
      background: rgba(0, 0, 0, 0.1);
      margin-bottom: 16px;
    }

    .upload-zone:hover, .upload-zone.dragover {
      border-color: var(--accent);
      background: rgba(59, 130, 246, 0.05);
    }

    .upload-zone svg {
      width: 32px;
      height: 32px;
      color: var(--text-muted);
      margin-bottom: 8px;
    }

    .upload-zone p {
      font-size: 0.82rem;
      color: var(--text-muted);
    }

    .upload-zone span {
      display: block;
      font-size: 0.72rem;
      color: var(--text-subtle);
      margin-top: 4px;
    }

    .uploaded-images-gallery {
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-height: 250px;
      overflow-y: auto;
      padding-right: 4px;
    }

    .uploaded-image-item {
      display: flex;
      align-items: center;
      gap: 12px;
      background: var(--bg-input);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px;
    }

    .uploaded-image-thumb {
      width: 48px;
      height: 48px;
      border-radius: 4px;
      object-fit: cover;
      border: 1px solid var(--border);
    }

    .uploaded-image-info {
      flex: 1;
      min-width: 0;
    }

    .uploaded-image-name {
      font-size: 0.75rem;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .uploaded-image-path {
      font-size: 0.65rem;
      color: var(--text-subtle);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .uploaded-image-actions {
      display: flex;
      gap: 4px;
    }

    .btn-icon {
      background: none;
      border: 1px solid var(--border);
      color: var(--text-muted);
      width: 28px;
      height: 28px;
      border-radius: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all 0.2s;
    }

    .btn-icon:hover {
      color: var(--text);
      border-color: var(--border-focus);
      background: var(--bg-card);
    }

    /* LIVE PREVIEW */
    .preview-box {
      font-size: 0.88rem;
      line-height: 1.8;
      max-height: 500px;
      overflow-y: auto;
      padding-right: 4px;
    }

    .preview-placeholder {
      color: var(--text-subtle);
      font-style: italic;
      text-align: center;
      padding: 40px 0;
    }

    /* DYNAMIC MARKDOWN PREVIEW HTML STYLES */
    .preview-html h1, .preview-html h2, .preview-html h3 {
      font-family: 'JetBrains Mono', monospace;
      font-weight: 500;
      margin-top: 20px;
      margin-bottom: 12px;
      color: var(--text);
    }
    .preview-html h1 { font-size: 1.4rem; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
    .preview-html h2 { font-size: 1.2rem; }
    .preview-html h3 { font-size: 1.05rem; }
    .preview-html p { margin-bottom: 16px; color: var(--text-muted); }
    .preview-html code { font-family: 'JetBrains Mono', monospace; background: var(--bg-input); padding: 2px 6px; border-radius: 4px; font-size: 0.85em; border: 1px solid var(--border); color: #f43f5e; }
    .preview-html pre { background: var(--bg-input); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin: 16px 0; overflow-x: auto; }
    .preview-html pre code { background: none; border: none; padding: 0; color: #38bdf8; font-size: 0.85rem; }
    .preview-html table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 0.82rem; }
    .preview-html th, .preview-html td { border: 1px solid var(--border); padding: 8px 12px; text-align: left; }
    .preview-html th { background: rgba(255,255,255,0.03); }
    .preview-html ul, .preview-html ol { margin-left: 20px; margin-bottom: 16px; color: var(--text-muted); }
    .preview-html li { margin-bottom: 4px; }
    .preview-html a { color: var(--accent); text-decoration: none; border-bottom: 1px dashed var(--accent); }
    .preview-html a:hover { border-bottom-style: solid; }
    .preview-html img { max-width: 100%; border-radius: 6px; border: 1px solid var(--border); margin: 12px 0; }

    /* NOTIFICATION TOAST */
    .toast {
      position: fixed;
      bottom: 24px;
      right: 24px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-left: 4px solid var(--accent);
      border-radius: 8px;
      padding: 16px 24px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.5);
      z-index: 10000;
      transform: translateY(150px);
      transition: all 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275);
      display: flex;
      align-items: center;
      gap: 12px;
      max-width: 400px;
    }

    .toast.show {
      transform: translateY(0);
    }

    .toast-success { border-left-color: var(--success); }
    .toast-error { border-left-color: var(--danger); }

    /* MODAL CONFIRMATION */
    .modal-overlay {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: rgba(0, 0, 0, 0.85);
      backdrop-filter: blur(4px);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 9999;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.25s;
    }

    .modal-overlay.show {
      opacity: 1;
      pointer-events: auto;
    }

    .modal-box {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 32px;
      width: 100%;
      max-width: 440px;
      transform: scale(0.9);
      transition: transform 0.25s cubic-bezier(0.175, 0.885, 0.32, 1.275);
    }

    .modal-overlay.show .modal-box {
      transform: scale(1);
    }

    .modal-box h3 {
      font-size: 1.25rem;
      margin-bottom: 12px;
    }

    .modal-box p {
      font-size: 0.9rem;
      color: var(--text-muted);
      margin-bottom: 24px;
      line-height: 1.5;
    }

    .modal-footer {
      display: flex;
      justify-content: flex-end;
      gap: 12px;
    }

    /* ANIMATIONS */
    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }

    /* RESPONSIVE layout */
    @media (max-width: 1024px) {
      .editor-layout {
        grid-template-columns: 1fr;
      }
    }
  </style>
</head>
<body>

  <div class="container">
    <!-- Header -->
    <header>
      <div class="logo">
        <img src="docs/Pavindran.jpg" alt="Pavindran Velalagan" class="logo-avatar" onerror="this.src='https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=100&q=80'">
        <div class="logo-text">
          <h1>Pavindran Velalagan</h1>
          <p>Portfolio Manager &mdash; Offline Local CMS</p>
        </div>
      </div>
      <div class="header-actions" id="header-actions">
        <button class="btn btn-primary" id="header-btn-new-blog" onclick="openNewEditor()">
          <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4"></path></svg>
          Write New Blog
        </button>
        <button class="btn btn-primary" id="header-btn-new-thought" onclick="openNewThoughtEditor()" style="display: none;">
          <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4"></path></svg>
          Add New Thought
        </button>
      </div>
    </header>

    <!-- Manager Selector Tabs -->
    <div class="mgr-nav" style="display: flex; gap: 8px; margin-bottom: 32px; border-bottom: 1px solid var(--border); padding-bottom: 16px;">
      <button class="btn btn-primary" id="nav-btn-blogs" onclick="switchManagerTab('blogs')">Manage Blogs</button>
      <button class="btn btn-secondary" id="nav-btn-thoughts" onclick="switchManagerTab('thoughts')">Manage Thoughts (Sticky Notes)</button>
    </div>

    <!-- DASHBOARD VIEW -->
    <div class="dashboard-view" id="dashboard-view">
      
      <!-- Blogs View Section -->
      <div id="blogs-view-section">
        <div class="search-row" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px;">
          <h2 style="font-size: 1.25rem; font-weight: 500;">Active Blogs</h2>
          <input type="text" id="blog-search" placeholder="Search blogs by title or tag..." oninput="filterBlogs()" style="max-width: 300px; background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 8px 14px; color: var(--text); font-size: 0.88rem;">
        </div>

        <div class="blogs-grid" id="blogs-grid">
          <!-- Rendered via JS -->
        </div>
      </div>

      <!-- Thoughts View Section -->
      <div id="thoughts-view-section" style="display: none;">
        <div class="search-row" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px;">
          <h2 style="font-size: 1.25rem; font-weight: 500;">Active Thoughts (Sticky Notes)</h2>
          <input type="text" id="thought-search" placeholder="Search thoughts..." oninput="filterThoughts()" style="max-width: 300px; background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 8px 14px; color: var(--text); font-size: 0.88rem;">
        </div>

        <div class="thoughts-admin-grid" id="thoughts-admin-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 20px;">
          <!-- Rendered via JS -->
        </div>
      </div>

    </div>

    <!-- EDITOR VIEW -->
    <div class="editor-view" id="editor-view">
      <div class="editor-layout">
        
        <!-- Main Form Panel -->
        <div class="form-panel">
          <div class="form-header">
            <h2 id="editor-form-title">Write New Blog</h2>
            <button class="btn btn-secondary" onclick="closeEditor()">
              Cancel
            </button>
          </div>

          <form id="blog-form" onsubmit="saveBlog(event)">
            <input type="hidden" id="blog-is-new" value="true">
            <input type="hidden" id="blog-id" value="">

            <div class="form-group">
              <label for="form-title">Blog Title</label>
              <input type="text" id="form-title" placeholder="e.g. My Robotics Experiments with ROS 2" required oninput="syncPreviewSlug()">
            </div>

            <div class="form-row">
              <div class="form-group">
                <label for="form-type">Rendering Mode</label>
                <select id="form-type" onchange="toggleContentInputs()">
                  <option value="single">Single Version Markdown (Recommended)</option>
                  <option value="double">Two Versions (Custom Names)</option>
                </select>
              </div>
              <div class="form-group">
                <label for="form-date">Publish Date</label>
                <input type="text" id="form-date" placeholder="e.g. May 28, 2026">
              </div>
            </div>

            <div class="form-row">
              <div class="form-group">
                <label for="form-keywords">Keywords (Comma separated)</label>
                <input type="text" id="form-keywords" placeholder="HPC, CUDA, PyTorch, Linux">
              </div>
              <div class="form-group">
                <label for="form-series">Series / Category</label>
                <input type="text" id="form-series" placeholder="e.g. Smart IV Project (defaults to Generic)">
              </div>
            </div>

            <div class="form-group">
              <label for="form-thumbnail">Thumbnail Image URL</label>
              <input type="text" id="form-thumbnail" placeholder="https://images.unsplash.com/... or upload local image below">
            </div>

            <div class="form-group">
              <label for="form-excerpt">Short Description (Excerpt)</label>
              <textarea id="form-excerpt" rows="3" placeholder="A concise, compelling overview of the blog for the listing card..." required></textarea>
            </div>

            <!-- Content Area: Single Markdown -->
            <div id="content-container-single" class="form-group">
              <label for="form-content">Markdown Blog Content</label>
              <textarea id="form-content" class="editor-textarea" placeholder="Write your full blog content in Markdown format..." oninput="updateLivePreview()"></textarea>
            </div>

            <!-- Content Area: Double Version -->
            <div id="content-container-double" class="form-group" style="display: none;">
              <label>Markdown Blog Content (Versioned)</label>
              <div class="form-row" style="margin-bottom: 12px; display: flex; gap: 8px;">
                <input type="text" id="form-v1-name" placeholder="Version 1 Name (e.g. Intermediate)" value="Intermediate" oninput="updateVersionTabs()" style="flex: 1; padding: 6px 10px; font-size: 0.85rem;">
                <input type="text" id="form-v2-name" placeholder="Version 2 Name (e.g. Beginner)" value="Beginner" oninput="updateVersionTabs()" style="flex: 1; padding: 6px 10px; font-size: 0.85rem;">
              </div>
              <div class="content-tabs">
                <button type="button" class="content-tab active" id="tab-v1" onclick="switchVersionTab('v1')">Intermediate</button>
                <button type="button" class="content-tab" id="tab-v2" onclick="switchVersionTab('v2')">Beginner</button>
              </div>
              <textarea id="form-content-v1" class="editor-textarea" placeholder="Write the version 1 content..." oninput="updateLivePreview()"></textarea>
              <textarea id="form-content-v2" class="editor-textarea" style="display: none;" placeholder="Write the version 2 content..." oninput="updateLivePreview()"></textarea>
            </div>

            <div class="form-row">
              <div class="form-group">
                <label for="form-youtube-id">YouTube Video ID (Optional)</label>
                <input type="text" id="form-youtube-id" placeholder="e.g. dQw4w9WgXcQ (ID part only)">
              </div>
              <div class="form-group">
                <label>Reference Links & Links</label>
                <div class="refs-container">
                  <div id="references-list">
                    <!-- Added dynamically -->
                  </div>
                  <button type="button" class="btn btn-secondary" onclick="addReferenceRow()" style="margin-top: 12px; width: 100%; padding: 6px 12px; font-size: 0.8rem;">
                    + Add Reference Link
                  </button>
                </div>
              </div>
            </div>

            <div style="display: flex; gap: 16px; border-top: 1px solid var(--border); padding-top: 24px; margin-top: 28px;">
              <button type="submit" class="btn btn-primary" style="flex: 1; padding: 12px 24px;">
                Publish to Portfolio
              </button>
              <button type="button" class="btn btn-secondary" onclick="closeEditor()" style="padding: 12px 24px;">
                Cancel
              </button>
            </div>
          </form>
        </div>

        <!-- Dynamic Side Panel (Images & Preview) -->
        <div class="side-panel">
          
          <!-- Image Uploader -->
          <div class="side-box">
            <h3>
              <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"></path></svg>
              Local Image Hub
            </h3>
            <div class="upload-zone" id="upload-zone" onclick="triggerFileSelect()" ondragover="handleDragOver(event)" ondragleave="handleDragLeave()" ondrop="handleDrop(event)">
              <input type="file" id="file-uploader" style="display: none;" onchange="handleFileSelect(event)" accept="image/*">
              <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"></path></svg>
              <p>Drag & Drop Image Here or <strong>Browse</strong></p>
              <span>Saved in blog/&lt;blog-id&gt;/images/</span>
            </div>
            
            <div class="uploaded-images-gallery" id="uploaded-images-gallery">
              <div class="preview-placeholder">No images uploaded for this blog yet.</div>
            </div>
          </div>

          <!-- Live Preview -->
          <div class="side-box">
            <h3>
              <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path><path stroke-linecap="round" stroke-linejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"></path></svg>
              Markdown Live Preview
            </h3>
            <div class="preview-box preview-html" id="preview-box">
              <div class="preview-placeholder">Start typing to see live rendering preview...</div>
            </div>
          </div>

        </div>

      </div>
    </div>
  </div>

    <!-- THOUGHT EDITOR MODAL -->
    <div class="modal-overlay" id="thought-modal" onclick="closeThoughtEditor()">
      <div class="modal-box" onclick="event.stopPropagation()" style="max-width: 500px; border-radius: 12px; transition: background 0.3s ease, transform 0.25s cubic-bezier(0.175, 0.885, 0.32, 1.275);">
        <h3 id="thought-editor-title" style="margin-bottom: 16px;">Add New Thought</h3>
        <form id="thought-form" onsubmit="saveThought(event)">
          <input type="hidden" id="thought-is-new" value="true">
          <input type="hidden" id="thought-id" value="">
          
          <div class="form-group">
            <label for="form-thought-text">Thought Content (20 - 150 words recommended)</label>
            <textarea id="form-thought-text" rows="6" placeholder="Type your thought here..." required style="width:100%; font-family: 'JetBrains Mono', monospace; font-size: 0.88rem; background: var(--bg-input); border: 1px solid var(--border); border-radius: 8px; padding: 12px; color: var(--text); resize: vertical;" oninput="updateThoughtPreview()"></textarea>
          </div>

          <div class="form-group">
            <label>Select Sticky Color</label>
            <div class="color-palette" style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px;"></div>
            <input type="hidden" id="form-thought-color" value="#fff475">
          </div>

          <div class="form-group">
            <label>Live Preview</label>
            <div id="thought-card-preview" style="border-radius: 8px; padding: 16px; min-height: 100px; display: flex; flex-direction: column; transition: all 0.25s ease; color: #1c1c1e !important; box-shadow: 0 4px 10px rgba(0,0,0,0.15); border: 1px solid rgba(0,0,0,0.06); font-family: 'JetBrains Mono', monospace; font-size: 0.82rem; margin-top: 8px;">
              <div id="thought-preview-text" style="white-space: pre-wrap; margin-bottom: 12px; flex: 1;">Preview text goes here...</div>
              <div style="display: flex; justify-content: flex-end; font-size: 0.7rem; color: rgba(0,0,0,0.45); border-top: 1px dashed rgba(0,0,0,0.06); padding-top: 8px;">
                <span id="thought-preview-date">May 31, 2026</span>
              </div>
            </div>
          </div>

          <div class="modal-footer" style="margin-top: 24px;">
            <button type="button" class="btn btn-secondary" onclick="closeThoughtEditor()">Cancel</button>
            <button type="submit" class="btn btn-primary" id="btn-save-thought">Upload Note</button>
          </div>
        </form>
      </div>
    </div>

    <!-- TOAST NOTIFICATION -->
    <div class="toast" id="toast">
    <div id="toast-icon"></div>
    <span id="toast-message">Action completed successfully</span>
  </div>

  <!-- MODAL DIALOG -->
  <div class="modal-overlay" id="confirm-modal" onclick="closeConfirmModal()">
    <div class="modal-box" onclick="event.stopPropagation()">
      <h3 id="modal-title">Delete Blog</h3>
      <p id="modal-message">Are you absolutely sure you want to delete this blog post? This will permanently erase the markdown file and its assets. This action is irreversible.</p>
      <div class="modal-footer">
        <button class="btn btn-secondary" onclick="closeConfirmModal()">Cancel</button>
        <button class="btn btn-danger" id="modal-confirm-btn">Yes, Delete Post</button>
      </div>
    </div>
  </div>

  <!-- CLIENT LOGIC JS -->
  <script>
    let blogsData = [];
    let activeTabVersion = 'v1';
    let blogToDeleteId = null;

    // Load blogs on start
    async function loadBlogs() {
      try {
        const res = await fetch('/api/blogs');
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.error || 'Error loading blogs from server');
        }
        blogsData = await res.json();
        renderBlogsGrid();
      } catch (err) {
        showToast(err.message || "Error loading blogs from server", "error");
      }
    }

    function renderBlogsGrid() {
      const grid = document.getElementById('blogs-grid');
      if (blogsData.length === 0) {
        grid.innerHTML = \`
          <div class="empty-state" style="grid-column: 1 / -1;">
            <h3>No blogs found</h3>
            <p>Get started by creating your very first portfolio blog post!</p>
            <button class="btn btn-primary" onclick="openNewEditor()">
              Write First Blog
            </button>
          </div>
        \`;
        return;
      }

      grid.innerHTML = blogsData.map(blog => {
        const isDouble = blog.filePathV1 || blog.contentV1;
        const typeLabel = isDouble ? 'Double-Version' : 'Single Markdown';
        const dateStr = blog.date || 'No date';
        
        return \`
          <div class="blog-card">
            <img src="\${blog.thumbnail}" alt="\${blog.title}" class="card-thumb" onerror="this.src='https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=600&q=80'">
            <div class="card-body">
              <div class="card-meta">
                <span class="mono">\${typeLabel}</span>
                <span>\${dateStr}</span>
              </div>
              <h3 class="card-title">\${blog.title}</h3>
              <p class="card-excerpt">\${blog.excerpt || 'No description provided.'}</p>
              <div class="card-tags">
                \${(blog.keywords || []).map(t => \`<span class="card-tag">\${t}</span>\`).join('')}
              </div>
              <div class="card-actions">
                <button class="btn btn-secondary" onclick="editBlog('\${blog.id}')" style="padding: 6px 12px; font-size: 0.8rem;">
                  Edit
                </button>
                <a class="btn btn-secondary" href="index.html?blog=\${blog.id}" target="_blank" style="padding: 6px 12px; font-size: 0.8rem;">
                  View Live
                </a>
                <button class="btn btn-danger" onclick="confirmDeleteBlog('\${blog.id}')" style="padding: 6px 12px; font-size: 0.8rem;">
                  Delete
                </button>
              </div>
            </div>
          </div>
        \`;
      }).join('');
    }

    // Filter Blogs
    function filterBlogs() {
      const search = document.getElementById('blog-search').value.toLowerCase();
      const cards = document.querySelectorAll('.blog-card');
      
      blogsData.forEach((blog, index) => {
        const card = cards[index];
        if (!card) return;
        const matchesTitle = blog.title.toLowerCase().includes(search);
        const matchesTags = (blog.keywords || []).some(t => t.toLowerCase().includes(search));
        const matchesExcerpt = (blog.excerpt || '').toLowerCase().includes(search);
        
        if (matchesTitle || matchesTags || matchesExcerpt) {
          card.style.display = 'flex';
        } else {
          card.style.display = 'none';
        }
      });
    }

    // Reference Management
    function addReferenceRow(text = '', url = '') {
      const list = document.getElementById('references-list');
      const row = document.createElement('div');
      row.className = 'ref-row';
      row.innerHTML = \`
        <input type="text" class="ref-text" placeholder="Title/Label" value="\${text}" required>
        <input type="url" class="ref-url" placeholder="https://..." value="\${url}" required>
        <button type="button" class="btn-icon btn-danger-text" onclick="this.parentElement.remove()" style="color: var(--danger); border-color: rgba(239,68,68,0.2); background: rgba(239,68,68,0.05);">
          &times;
        </button>
      \`;
      list.appendChild(row);
    }

    function getReferencesData() {
      const list = document.getElementById('references-list');
      const rows = list.querySelectorAll('.ref-row');
      const refs = [];
      rows.forEach(row => {
        const text = row.querySelector('.ref-text').value.trim();
        const url = row.querySelector('.ref-url').value.trim();
        if (text && url) {
          refs.push({ text, url });
        }
      });
      return refs;
    }

    // Form Controls
    function toggleContentInputs() {
      const type = document.getElementById('form-type').value;
      const single = document.getElementById('content-container-single');
      const double = document.getElementById('content-container-double');
      
      if (type === 'double') {
        single.style.display = 'none';
        double.style.display = 'block';
      } else {
        single.style.display = 'block';
        double.style.display = 'none';
      }
      updateLivePreview();
    }

    function switchVersionTab(ver) {
      activeTabVersion = ver;
      const t1 = document.getElementById('tab-v1');
      const t2 = document.getElementById('tab-v2');
      const textV1 = document.getElementById('form-content-v1');
      const textV2 = document.getElementById('form-content-v2');

      if (ver === 'v1') {
        t1.classList.add('active');
        t2.classList.remove('active');
        textV1.style.display = 'block';
        textV2.style.display = 'none';
      } else {
        t2.classList.add('active');
        t1.classList.remove('active');
        textV2.style.display = 'block';
        textV1.style.display = 'none';
      }
      updateLivePreview();
    }

    function updateVersionTabs() {
      const v1Name = document.getElementById('form-v1-name').value || 'Version 1';
      const v2Name = document.getElementById('form-v2-name').value || 'Version 2';
      document.getElementById('tab-v1').textContent = v1Name;
      document.getElementById('tab-v2').textContent = v2Name;
    }

    function getFormSlug() {
      const isNew = document.getElementById('blog-is-new').value === 'true';
      if (!isNew) {
        return document.getElementById('blog-id').value;
      }
      const title = document.getElementById('form-title').value.trim();
      return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
    }

    function syncPreviewSlug() {
      const slug = getFormSlug();
      const uploadHelper = document.querySelector('#upload-zone span');
      if (slug) {
        uploadHelper.innerHTML = \`Saved in blog/<strong>\${slug}</strong>/images/\`;
      } else {
        uploadHelper.innerHTML = \`Saved in blog/&lt;blog-id&gt;/images/\`;
      }
    }

    // Editor Views Toggle
    function openNewEditor() {
      document.getElementById('dashboard-view').style.display = 'none';
      document.getElementById('header-actions').style.display = 'none';
      document.getElementById('editor-view').style.display = 'block';
      
      // Reset Form
      document.getElementById('blog-form').reset();
      document.getElementById('blog-is-new').value = 'true';
      document.getElementById('blog-id').value = '';
      document.getElementById('references-list').innerHTML = '';
      document.getElementById('editor-form-title').textContent = "Write New Blog";
      document.getElementById('form-date').value = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
      document.getElementById('form-v1-name').value = 'Intermediate';
      document.getElementById('form-v2-name').value = 'Beginner';
      updateVersionTabs();
      
      toggleContentInputs();
      syncPreviewSlug();
      renderImagesGallery([]);
      updateLivePreview();
    }

    function editBlog(id) {
      const blog = blogsData.find(b => b.id === id);
      if (!blog) return;

      document.getElementById('dashboard-view').style.display = 'none';
      document.getElementById('header-actions').style.display = 'none';
      document.getElementById('editor-view').style.display = 'block';
      
      document.getElementById('editor-form-title').textContent = "Edit Blog Post";
      document.getElementById('blog-is-new').value = 'false';
      document.getElementById('blog-id').value = blog.id;
      
      document.getElementById('form-title').value = blog.title || '';
      document.getElementById('form-date').value = blog.date || '';
      document.getElementById('form-series').value = blog.series || '';
      document.getElementById('form-keywords').value = (blog.keywords || []).join(', ');
      document.getElementById('form-thumbnail').value = blog.thumbnail || '';
      document.getElementById('form-excerpt').value = blog.excerpt || '';
      document.getElementById('form-youtube-id').value = blog.youtubeId || '';

      // Set references
      const refsList = document.getElementById('references-list');
      refsList.innerHTML = '';
      (blog.references || []).forEach(ref => {
        addReferenceRow(ref.text, ref.url);
      });

      // Type and Content detection
      const isDouble = blog.filePathV1 || blog.contentV1;
      if (isDouble) {
        document.getElementById('form-type').value = 'double';
        document.getElementById('form-v1-name').value = blog.v1Name || 'Intermediate';
        document.getElementById('form-v2-name').value = blog.v2Name || 'Beginner';
        document.getElementById('form-content-v1').value = blog.contentV1 || '';
        document.getElementById('form-content-v2').value = blog.contentV2 || '';
        updateVersionTabs();
      } else {
        document.getElementById('form-type').value = 'single';
        document.getElementById('form-content').value = blog.content || '';
      }

      toggleContentInputs();
      syncPreviewSlug();

      // Scan existing markdown images to render in local gallery
      const allMarkdownText = isDouble 
        ? (blog.contentV1 + ' ' + blog.contentV2) 
        : (blog.content || '');
      const regex = /!\\[.*?\\]\\(((?:docs\\/images|blog)\\/[^\\)]+)\\)/g;
      const images = [];
      let match;
      while ((match = regex.exec(allMarkdownText)) !== null) {
        if (!images.includes(match[1])) {
          images.push(match[1]);
        }
      }
      renderImagesGallery(images);
      updateLivePreview();
    }

    function closeEditor() {
      document.getElementById('editor-view').style.display = 'none';
      document.getElementById('dashboard-view').style.display = 'block';
      document.getElementById('header-actions').style.display = 'block';
      loadBlogs();
    }

    // Save Blog Form Action
    async function saveBlog(e) {
      e.preventDefault();
      
      const title = document.getElementById('form-title').value.trim();
      const id = document.getElementById('blog-id').value;
      const isNew = document.getElementById('blog-is-new').value === 'true';
      const type = document.getElementById('form-type').value;
      const date = document.getElementById('form-date').value.trim();
      const thumbnail = document.getElementById('form-thumbnail').value.trim();
      const excerpt = document.getElementById('form-excerpt').value.trim();
      const youtubeId = document.getElementById('form-youtube-id').value.trim();
      const series = document.getElementById('form-series').value.trim() || 'Generic';
      
      const keywords = document.getElementById('form-keywords').value
        .split(',')
        .map(kw => kw.trim())
        .filter(kw => kw.length > 0);

      const references = getReferencesData();
      
      const payload = {
        id,
        isNew,
        title,
        type,
        date,
        series,
        keywords,
        thumbnail,
        excerpt,
        youtubeId,
        references
      };

      if (type === 'double') {
        payload.v1Name = document.getElementById('form-v1-name').value.trim() || 'Intermediate';
        payload.v2Name = document.getElementById('form-v2-name').value.trim() || 'Beginner';
        payload.contentV1 = document.getElementById('form-content-v1').value;
        payload.contentV2 = document.getElementById('form-content-v2').value;
      } else {
        payload.content = document.getElementById('form-content').value;
      }

      try {
        const res = await fetch('/api/blogs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        
        const data = await res.json();
        if (data.success) {
          showToast(\`Blog "\${title}" saved successfully!\`, "success");
          setTimeout(() => closeEditor(), 1000);
        } else {
          showToast(data.error || "Save operation failed", "error");
        }
      } catch (err) {
        showToast("Server communication error", "error");
      }
    }

    // Delete Blog Action
    function confirmDeleteBlog(id) {
      blogToDeleteId = id;
      const blog = blogsData.find(b => b.id === id);
      document.getElementById('modal-title').textContent = "Delete Blog Post";
      document.getElementById('modal-message').innerHTML = \`Are you sure you want to permanently delete <strong>"\${blog.title}"</strong>?<br><br>This will erase its raw data, markdown files, and any uploaded assets in <code>blog/\${blog.id}/images/</code>. This action is irreversible.\`;
      document.getElementById('confirm-modal').classList.add('show');
      
      document.getElementById('modal-confirm-btn').onclick = async () => {
        try {
          const res = await fetch(\`/api/blogs/\${blogToDeleteId}\`, { method: 'DELETE' });
          const data = await res.json();
          if (data.success) {
            showToast("Blog post deleted successfully", "success");
            loadBlogs();
          } else {
            showToast(data.error || "Delete failed", "error");
          }
        } catch (err) {
          showToast("Server connection error", "error");
        } finally {
          closeConfirmModal();
        }
      };
    }

    function closeConfirmModal() {
      document.getElementById('confirm-modal').classList.remove('show');
      blogToDeleteId = null;
    }

    // Image Uploading logic
    function triggerFileSelect() {
      document.getElementById('file-uploader').click();
    }

    function handleDragOver(e) {
      e.preventDefault();
      document.getElementById('upload-zone').classList.add('dragover');
    }

    function handleDragLeave() {
      document.getElementById('upload-zone').classList.remove('dragover');
    }

    function handleDrop(e) {
      e.preventDefault();
      document.getElementById('upload-zone').classList.remove('dragover');
      if (e.dataTransfer.files.length > 0) {
        uploadFile(e.dataTransfer.files[0]);
      }
    }

    function handleFileSelect(e) {
      if (e.target.files.length > 0) {
        uploadFile(e.target.files[0]);
      }
    }

    async function uploadFile(file) {
      const slug = getFormSlug();
      if (!slug) {
        showToast("Please write a Title first to generate a Blog ID folder!", "error");
        return;
      }

      showToast("Uploading image...", "info");
      const formData = new FormData();
      formData.append('image', file);

      try {
        const res = await fetch('/api/upload', {
          method: 'POST',
          headers: {
            'x-blog-id': slug
          },
          body: formData
        });
        
        const data = await res.json();
        if (data.success) {
          showToast("Image uploaded successfully!", "success");
          
          // Append image to gallery
          const currentImages = getGalleryImages();
          currentImages.push(data.filePath);
          renderImagesGallery(currentImages);

          // Auto-set as thumbnail if it's the first image
          const thumbInput = document.getElementById('form-thumbnail');
          if (!thumbInput.value) {
            thumbInput.value = data.filePath;
          }
        } else {
          showToast(data.error || "Upload failed", "error");
        }
      } catch (err) {
        showToast("Error connecting to upload API", "error");
      }
    }

    function getGalleryImages() {
      const items = document.querySelectorAll('.uploaded-image-item');
      const images = [];
      items.forEach(item => {
        const path = item.querySelector('.uploaded-image-path').textContent;
        images.push(path);
      });
      return images;
    }

    function renderImagesGallery(images) {
      const gallery = document.getElementById('uploaded-images-gallery');
      if (images.length === 0) {
        gallery.innerHTML = '<div class="preview-placeholder">No images uploaded for this blog yet.</div>';
        return;
      }

      gallery.innerHTML = images.map(img => {
        const fileName = img.split('/').pop();
        return \`
          <div class="uploaded-image-item">
            <img src="\${img}" class="uploaded-image-thumb" onerror="this.src='https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=100&q=80'">
            <div class="uploaded-image-info">
              <div class="uploaded-image-name">\${fileName}</div>
              <div class="uploaded-image-path">\${img}</div>
            </div>
            <div class="uploaded-image-actions">
              <button type="button" class="btn-icon" onclick="copyImageMarkdown('\${img}', '\${fileName}')" title="Copy Markdown Tag">
                <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3m2 4H10m0 0l3-3m-3 3l3 3"></path></svg>
              </button>
              <button type="button" class="btn-icon" onclick="insertImageAtCursor('\${img}', '\${fileName}')" title="Insert into Editor">
                📥
              </button>
            </div>
          </div>
        \`;
      }).join('');
    }

    function copyImageMarkdown(path, name) {
      const tag = \`![\${name}](\${path})\`;
      navigator.clipboard.writeText(tag).then(() => {
        showToast("Markdown tag copied to clipboard!", "success");
      });
    }

    function insertImageAtCursor(path, name) {
      const type = document.getElementById('form-type').value;
      const activeTextareaId = type === 'double' 
        ? (activeTabVersion === 'v1' ? 'form-content-v1' : 'form-content-v2')
        : 'form-content';
      
      const textarea = document.getElementById(activeTextareaId);
      const tag = \`\\n![\${name}](\${path})\\n\`;
      
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const text = textarea.value;
      
      textarea.value = text.substring(0, start) + tag + text.substring(end);
      textarea.focus();
      textarea.selectionStart = start + tag.length;
      textarea.selectionEnd = start + tag.length;
      updateLivePreview();
      showToast("Inserted image into Markdown!", "success");
    }

    // Markdown Parser Client Helper
    function parseInlineMarkdown(text) {
      // Bold
      text = text.replace(/\\*\\*(.*?)\\*\\*/g, '<strong>$1</strong>');
      // Italic
      text = text.replace(/\\*(.*?)\\*/g, '<em>$1</em>');
      text = text.replace(/_(.*?)_/g, '<em>$1</em>');
      // Code inline
      text = text.replace(/\`(.*?)\`/g, '<code>$1</code>');
      // Link
      text = text.replace(/\\[(.*?)\\]\\((.*?)\\)/g, '<a href="$2" target="_blank">$1</a>');
      return text;
    }

    function clientParseMarkdown(md) {
      if (!md) return '<div class="preview-placeholder">Start typing to see live rendering preview...</div>';
      
      const lines = md.split('\\n');
      let html = '';
      let inCode = false;
      let codeContent = [];
      let inTable = false;
      let tableRows = [];
      let inList = false;
      let listItems = [];
      
      function flushList() {
        if (listItems.length > 0) {
          html += '<ul>' + listItems.map(item => \`<li>\${parseInlineMarkdown(item)}</li>\`).join('') + '</ul>';
          listItems = [];
          inList = false;
        }
      }

      function flushTable() {
        if (tableRows.length > 0) {
          let tableHtml = '<table>';
          let startIdx = 0;
          if (tableRows.length > 1 && tableRows[1].every(cell => cell.trim().match(/^:?-+:?$/) || cell.trim() === '')) {
            tableHtml += '<thead><tr>' + tableRows[0].map(cell => \`<th>\${parseInlineMarkdown(cell.trim())}</th>\`).join('') + '</tr></thead>';
            startIdx = 2;
          }
          tableHtml += '<tbody>';
          for (let i = startIdx; i < tableRows.length; i++) {
            if (tableRows[i].length === 1 && tableRows[i][0] === '') continue;
            tableHtml += '<tr>' + tableRows[i].map(cell => \`<td>\${parseInlineMarkdown(cell.trim())}</td>\`).join('') + '</tr>';
          }
          tableHtml += '</tbody></table>';
          html += \`<div style="overflow-x:auto;">\${tableHtml}</div>\`;
          tableRows = [];
          inTable = false;
        }
      }

      for (let i = 0; i < lines.length; i++) {
        let line = lines[i];

        if (line.trim().startsWith('\`\`\`')) {
          if (inCode) {
            html += \`<pre><code>\${codeContent.join('\\n')}</code></pre>\`;
            codeContent = [];
            inCode = false;
          } else {
            flushList();
            flushTable();
            inCode = true;
          }
          continue;
        }

        if (inCode) {
          codeContent.push(line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
          continue;
        }

        // Tables
        if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
          flushList();
          inTable = true;
          const cells = line.trim().split('|').slice(1, -1);
          tableRows.push(cells);
          continue;
        } else if (inTable) {
          flushTable();
        }

        // Headers
        if (line.trim().startsWith('#')) {
          flushList();
          flushTable();
          const match = line.trim().match(/^(#{1,6})\\s+(.*)$/);
          if (match) {
            const lvl = match[1].length;
            const content = parseInlineMarkdown(match[2]);
            html += \`<h\${lvl + 1}>\${content}</h\${lvl + 1}>\`;
            continue;
          }
        }

        // Lists
        if (line.trim().startsWith('- ') || line.trim().startsWith('* ')) {
          flushTable();
          inList = true;
          listItems.push(line.trim().substring(2));
          continue;
        }

        // Empty line
        if (line.trim() === '') {
          flushList();
          flushTable();
          continue;
        }

        // Regular paragraph
        flushList();
        flushTable();
        html += \`<p>\${parseInlineMarkdown(line.trim())}</p>\`;
      }

      flushList();
      flushTable();
      return html;
    }

    function updateLivePreview() {
      const type = document.getElementById('form-type').value;
      const activeTextareaId = type === 'double' 
        ? (activeTabVersion === 'v1' ? 'form-content-v1' : 'form-content-v2')
        : 'form-content';
      
      const textarea = document.getElementById(activeTextareaId);
      const preview = document.getElementById('preview-box');
      
      if (!textarea) return;
      const html = clientParseMarkdown(textarea.value);
      preview.innerHTML = \`<div class="preview-html">\${html}</div>\`;
    }

    // TOAST SYSTEM
    function showToast(message, type = 'info') {
      const toast = document.getElementById('toast');
      const icon = document.getElementById('toast-icon');
      const msgSpan = document.getElementById('toast-message');
      
      toast.className = 'toast show toast-' + type;
      msgSpan.textContent = message;

      if (type === 'success') icon.textContent = '✔️';
      else if (type === 'error') icon.textContent = '❌';
      else icon.textContent = 'ℹ️';

      setTimeout(() => {
        toast.classList.remove('show');
      }, 3000);
    }

    // ===== CLIENT SIDE THOUGHTS LOGIC =====
    let thoughtsData = [];
    let currentManagerTab = 'blogs';

    function switchManagerTab(tab) {
      currentManagerTab = tab;
      const blogsSec = document.getElementById('blogs-view-section');
      const thoughtsSec = document.getElementById('thoughts-view-section');
      
      const navBlogs = document.getElementById('nav-btn-blogs');
      const navThoughts = document.getElementById('nav-btn-thoughts');
      
      const btnNewBlog = document.getElementById('header-btn-new-blog');
      const btnNewThought = document.getElementById('header-btn-new-thought');

      if (tab === 'blogs') {
        blogsSec.style.display = 'block';
        thoughtsSec.style.display = 'none';
        
        navBlogs.className = 'btn btn-primary';
        navThoughts.className = 'btn btn-secondary';
        
        btnNewBlog.style.display = 'inline-flex';
        btnNewThought.style.display = 'none';
      } else {
        blogsSec.style.display = 'none';
        thoughtsSec.style.display = 'block';
        
        navBlogs.className = 'btn btn-secondary';
        navThoughts.className = 'btn btn-primary';
        
        btnNewBlog.style.display = 'none';
        btnNewThought.style.display = 'inline-flex';
        loadThoughts();
      }
    }

    async function loadThoughts() {
      try {
        const res = await fetch('/api/thoughts');
        thoughtsData = await res.json();
        renderThoughtsGrid();
      } catch (err) {
        showToast("Error loading thoughts", "error");
      }
    }

    function renderThoughtsGrid() {
      const grid = document.getElementById('thoughts-admin-grid');
      if (thoughtsData.length === 0) {
        grid.innerHTML = \`
          <div class="empty-state" style="grid-column: 1 / -1;">
            <h3>No thoughts found</h3>
            <p>Get started by typing and uploading your very first sticky note thought!</p>
            <button class="btn btn-primary" onclick="openNewThoughtEditor()">
              Add First Thought
            </button>
          </div>
\`;
        return;
      }

      grid.innerHTML = thoughtsData.map(thought => {
        return \`
          <div class="thought-card" style="background-color: \${thought.color}; border-radius: 8px; padding: 18px; display: flex; flex-direction: column; min-height: 160px; border: 1px solid rgba(0,0,0,0.06); color: #1c1c1e !important; box-shadow: 0 4px 6px rgba(0,0,0,0.04); justify-content: space-between;">
            <div style="white-space: pre-wrap; font-family: 'JetBrains Mono', monospace; font-size: 0.82rem; margin-bottom: 12px; line-height: 1.5; color: #1c1c1e !important;">\${clientParseMarkdown(thought.text)}</div>
            <div>
              <div style="font-size: 0.68rem; color: rgba(0,0,0,0.45); margin-bottom: 10px; border-top: 1px dashed rgba(0,0,0,0.08); padding-top: 6px; text-align: right;">\${thought.date}</div>
              <div style="display: flex; gap: 8px; justify-content: flex-end;">
                <button class="btn" onclick="editThought('\${thought.id}')" style="padding: 4px 10px; font-size: 0.75rem; background: rgba(255,255,255,0.75); color: #111; border: 1px solid rgba(0,0,0,0.12); font-weight: 500;">Edit</button>
                <button class="btn btn-danger" onclick="confirmDeleteThought('\${thought.id}')" style="padding: 4px 10px; font-size: 0.75rem;">Delete</button>
              </div>
            </div>
          </div>
\`;
      }).join('');
    }

    function filterThoughts() {
      const search = document.getElementById('thought-search').value.toLowerCase();
      const cards = document.querySelectorAll('#thoughts-admin-grid > div');
      
      thoughtsData.forEach((thought, index) => {
        const card = cards[index];
        if (!card) return;
        
        if (thought.text.toLowerCase().includes(search)) {
          card.style.display = 'flex';
        } else {
          card.style.display = 'none';
        }
      });
    }

    const defaultColors = [
      '#fff475', // Yellow
      '#cbf0f8', // Blue
      '#ccff90', // Green
      '#fdcfe8', // Pink
      '#d7aefb', // Purple
      '#f28b82', // Red
      '#a7ffeb', // Teal
      '#e8eaed'  // Grey
    ];

    function renderColorPalette(selectedColor = '#fff475') {
      const palette = document.querySelector('.color-palette');
      palette.innerHTML = defaultColors.map(color => {
        const isSelected = color === selectedColor ? 'border: 2px solid var(--text); transform: scale(1.15);' : 'border: 1px solid var(--border);';
        return \`
          <div onclick="selectThoughtColor('\${color}')" style="background-color: \${color}; width: 30px; height: 30px; border-radius: 50%; cursor: pointer; transition: all 0.2s; \${isSelected}" title="\${color}"></div>
\`;
      }).join('');
    }

    function selectThoughtColor(color) {
      document.getElementById('form-thought-color').value = color;
      
      // Update preview card background
      const preview = document.getElementById('thought-card-preview');
      preview.style.backgroundColor = color;
      
      // Keep style: update editor modal content background too!
      const modal = document.querySelector('#thought-modal .modal-box');
      modal.style.backgroundColor = color;
      modal.style.color = '#1c1c1e';
      const inputs = modal.querySelectorAll('label, h3');
      inputs.forEach(el => el.style.color = '#1c1c1e');
      
      renderColorPalette(color);
    }

    function updateThoughtPreview() {
      const text = document.getElementById('form-thought-text').value;
      const previewText = document.getElementById('thought-preview-text');
      
      if (text.trim() === '') {
        previewText.textContent = "Preview text goes here...";
        previewText.style.fontStyle = 'italic';
        previewText.style.opacity = '0.5';
      } else {
        previewText.innerHTML = clientParseMarkdown(text);
        previewText.style.fontStyle = 'normal';
        previewText.style.opacity = '1';
      }
    }

    function openNewThoughtEditor() {
      document.getElementById('thought-form').reset();
      document.getElementById('thought-is-new').value = 'true';
      document.getElementById('thought-id').value = '';
      
      document.getElementById('thought-editor-title').textContent = "Add New Thought";
      document.getElementById('thought-preview-date').textContent = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
      
      selectThoughtColor('#fff475');
      updateThoughtPreview();
      
      document.getElementById('thought-modal').classList.add('show');
    }

    function editThought(id) {
      const thought = thoughtsData.find(t => t.id === id);
      if (!thought) return;

      document.getElementById('thought-is-new').value = 'false';
      document.getElementById('thought-id').value = thought.id;
      document.getElementById('form-thought-text').value = thought.text;
      document.getElementById('thought-preview-date').textContent = thought.date || '';

      document.getElementById('thought-editor-title').textContent = "Edit Sticky Note Thought";
      
      selectThoughtColor(thought.color || '#fff475');
      updateThoughtPreview();
      
      document.getElementById('thought-modal').classList.add('show');
    }

    function closeThoughtEditor() {
      // Restore modal styling variables to default
      const modal = document.querySelector('#thought-modal .modal-box');
      modal.style.backgroundColor = '';
      modal.style.color = '';
      const inputs = modal.querySelectorAll('label, h3');
      inputs.forEach(el => el.style.color = '');
      
      document.getElementById('thought-modal').classList.remove('show');
    }

    async function saveThought(e) {
      e.preventDefault();
      
      const id = document.getElementById('thought-id').value;
      const isNew = document.getElementById('thought-is-new').value === 'true';
      const text = document.getElementById('form-thought-text').value.trim();
      const color = document.getElementById('form-thought-color').value;
      const date = document.getElementById('thought-preview-date').textContent;

      const payload = {
        id,
        isNew,
        text,
        color,
        date
      };

      try {
        const res = await fetch('/api/thoughts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const data = await res.json();
        if (data.success) {
          showToast("Thought uploaded to sticky board!", "success");
          closeThoughtEditor();
          loadThoughts();
        } else {
          showToast(data.error || "Failed to save thought", "error");
        }
      } catch (err) {
        showToast("Error communicating with server", "error");
      }
    }

    function confirmDeleteThought(id) {
      const thought = thoughtsData.find(t => t.id === id);
      if (!thought) return;

      document.getElementById('modal-title').textContent = "Delete Sticky Note";
      document.getElementById('modal-message').innerHTML = \`Are you absolutely sure you want to delete this thought sticky note?<br><br>Content snippet:<br><i>"\${thought.text.substring(0, 80)}..."</i><br><br>This action is irreversible.\`;
      
      document.getElementById('confirm-modal').classList.add('show');
      
      document.getElementById('modal-confirm-btn').onclick = async () => {
        try {
          const res = await fetch(\`/api/thoughts/\${id}\`, { method: 'DELETE' });
          const data = await res.json();
          if (data.success) {
            showToast("Thought sticky note deleted successfully", "success");
            loadThoughts();
          } else {
            showToast(data.error || "Delete failed", "error");
          }
        } catch (err) {
          showToast("Server connection error", "error");
        } finally {
          closeConfirmModal();
        }
      };
    }

    // Init onload
    function initApp() {
      loadBlogs();
      loadThoughts();
    }
    window.onload = initApp;
  </script>
</body>
</html>
`;
}
