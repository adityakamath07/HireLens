const form = document.querySelector('#search-form');
const input = document.querySelector('#github-query');
const error = document.querySelector('#search-error');
let githubRateLimitRemaining = null;
let githubRateLimitReset = null;

function storageRead(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); }
  catch { return null; }
}

function storageWrite(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { /* Continue without browser storage when it is full or disabled. */ }
}

function rateLimitMessage() {
  if (!githubRateLimitReset) return 'GitHub API rate limit reached. Try again later.';
  const reset = new Date(githubRateLimitReset * 1000);
  return `GitHub API rate limit reached. It resets at ${reset.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
}

function getUsername(value) {
  const clean = value.trim().replace(/^@/, '');
  if (!clean) return '';

  // Accept a username directly (the original flow only recognized GitHub URLs).
  if (/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(clean) && clean.length <= 39) {
    return clean;
  }

  try {
    const url = new URL(clean.includes('://') ? clean : `https://${clean}`);
    if (!/(^|\.)github\.com$/i.test(url.hostname)) return '';
    return url.pathname.split('/').filter(Boolean)[0] || '';
  } catch {
    return '';
  }
}

async function githubGet(path) {
  const canCache = path.startsWith('/users/') && !path.includes('/git/trees/');
  const cacheKey = `hirelens-api-v2:${path}`;
  const cached = canCache ? storageRead(cacheKey) : null;
  if (cached && Date.now() - cached.savedAt < 10 * 60 * 1000) return cached.data;

  let response;
  try {
    response = await fetch(`https://api.github.com${path}`, {
      headers: { Accept: 'application/vnd.github+json' }
    });
  } catch (networkError) {
    if (cached && Date.now() - cached.savedAt < 24 * 60 * 60 * 1000) return cached.data;
    throw networkError;
  }
  const remaining = response.headers.get('X-RateLimit-Remaining');
  const reset = response.headers.get('X-RateLimit-Reset');
  if (remaining !== null) githubRateLimitRemaining = Number(remaining);
  if (reset !== null) githubRateLimitReset = Number(reset);
  if (!response.ok) {
    if (response.status === 404) throw new Error('GitHub could not find that public profile. Check the username and try again.');
    if (response.status === 403 || response.status === 429) {
      if (cached && Date.now() - cached.savedAt < 24 * 60 * 60 * 1000) return cached.data;
      if (githubRateLimitRemaining === 0) throw new Error(rateLimitMessage());
      throw new Error('GitHub temporarily rejected API requests. Please wait a little and try again.');
    }
    throw new Error(`GitHub request failed (${response.status}). Please try again.`);
  }
  const data = await response.json();
  if (canCache) storageWrite(cacheKey, { savedAt: Date.now(), data });
  return data;
}

function text(element, value) { element.textContent = value; }

async function getReadme(repo) {
  if (!repo?.default_branch) return '';
  const branch = repo.default_branch.split('/').map(encodeURIComponent).join('/');
  const filenames = ['README.md', 'README.MD', 'readme.md', 'README.rst', 'README.txt'];
  for (const filename of filenames) {
    try {
      const url = `https://raw.githubusercontent.com/${encodeURIComponent(repo.owner.login)}/${encodeURIComponent(repo.name)}/${branch}/${filename}`;
      const response = await fetch(url);
      if (response.ok) return response.text();
    } catch {
      // Public repositories can omit README files or block raw content access.
    }
  }
  return '';
}

async function mapWithLimit(items, limit, callback) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await callback(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function analyzeRepository(repo, readme) {
  const content = `${repo.description || ''}\n${readme}`;
  const lower = content.toLowerCase();
  const workInProgress = /\b(work in progress|wip|under development|currently building|not finished|unfinished|planned features)\b/i.test(content);
  const declaredComplete = /\b(completed|finished|production[- ]ready|live demo|deployed project)\b/i.test(content);
  const hasUsage = /^#{1,4}\s*(usage|installation|getting started|quick ?start|run locally|how to use)\b/im.test(readme) || /\b(npm install|pip install|docker compose up|quick start|get started)\b/i.test(readme);
  const substantialReadme = readme.trim().length >= 350;
  const signals = [
    Boolean(repo.description),
    substantialReadme,
    hasUsage,
    Boolean(repo.license),
    Boolean(repo.homepage)
  ].filter(Boolean).length;
  const complete = !workInProgress && (declaredComplete || (signals >= 3 && substantialReadme));
  const reasons = [];
  if (workInProgress) reasons.push('README describes active work');
  else if (declaredComplete) reasons.push('README describes a finished or deployed project');
  else {
    if (substantialReadme) reasons.push('substantial README');
    if (hasUsage) reasons.push('usage instructions');
    if (repo.description) reasons.push('repository description');
    if (repo.license) reasons.push('license');
    if (repo.homepage) reasons.push('project link');
  }
  repo.analysisReason = workInProgress
    ? reasons[0]
    : complete
      ? `Completion signals: ${reasons.join(', ')}`
      : `Limited completion evidence: ${reasons.length ? reasons.join(', ') : 'README or project details are sparse'}`;
  repo.readme = readme;
  repo.analysisSignals = signals;
  return { ...repo, content, lower, complete, workInProgress, declaredComplete, hasUsage, substantialReadme };
}

async function scanRepositoryCode(repo) {
  try {
    const tree = await githubGet(`/repos/${encodeURIComponent(repo.owner.login)}/${encodeURIComponent(repo.name)}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`);
    const ignoredPath = /(^|\/)(node_modules|vendor|dist|build|coverage|\.next|\.git|generated)(\/|$)/i;
    const sourcePath = /\.(js|jsx|ts|tsx|py|java|c|h|cc|cpp|hpp|go|rs|php|rb|cs|swift|kt|kts|vue|svelte|sh|sql)$/i;
    const sourceFiles = tree.tree
      .filter((file) => file.type === 'blob' && file.size >= 120 && file.size <= 40000 && sourcePath.test(file.path) && !ignoredPath.test(file.path) && !/\.min\.|\.lock\./i.test(file.path));
    const candidates = sourceFiles
      .sort((a, b) => Number(/^(src|app|lib|components|pages)\//i.test(b.path)) - Number(/^(src|app|lib|components|pages)\//i.test(a.path)) || b.size - a.size)
      .slice(0, 12);
    if (!candidates.length) return { repo, score: null, evidence: ['No supported source files found'] };

    const files = await mapWithLimit(candidates, 4, async (file) => {
      try {
        const branchPath = repo.default_branch.split('/').map(encodeURIComponent).join('/');
        const path = file.path.split('/').map(encodeURIComponent).join('/');
        const response = await fetch(`https://raw.githubusercontent.com/${encodeURIComponent(repo.owner.login)}/${encodeURIComponent(repo.name)}/${branchPath}/${path}`);
        return response.ok ? { path: file.path, code: await response.text() } : null;
      } catch { return null; }
    });
    const usable = files.filter(Boolean);
    if (!usable.length) return { repo, score: null, evidence: ['Could not read source files'] };

    const code = usable.map((file) => file.code).join('\n');
    const lines = code.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const commentLines = lines.filter((line) => /^(\/\/|\/\*|\*|#)/.test(line));
    const normalizedLines = lines.map((line) => line.replace(/\s+/g, ' ').replace(/\b\d+\b/g, 'N')).filter((line) => line.length > 24 && !/^(import |from |const .* = require\(|export \{)/.test(line));
    const frequencies = new Map();
    normalizedLines.forEach((line) => frequencies.set(line, (frequencies.get(line) || 0) + 1));
    const repeatedLines = [...frequencies.values()].filter((count) => count >= 3).reduce((sum, count) => sum + count, 0);
    const repetitionRate = normalizedLines.length ? repeatedLines / normalizedLines.length : 0;
    const functionCount = (code.match(/\bfunction\s+[A-Za-z_$][\w$]*\s*\(|\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g) || []).length;
    const toolArtifacts = /lovable-tagger|data-lovable|v0 by vercel|bolt\.new generated/i.test(code);

    let score = 5;
    const evidence = [];
    if (toolArtifacts) { score += 72; evidence.push('Known AI builder artifact found in source'); }
    // Broad project-shape signals are suggestive, not proof; ordinary style quirks no longer dominate.
    if (sourceFiles.length >= 5) { score += 25; evidence.push(`${sourceFiles.length} substantial source files`); }
    if (lines.length >= 600) { score += 25; evidence.push(`${lines.length} non-empty lines across sampled code`); }
    if (functionCount >= 25) { score += 20; evidence.push(`${functionCount} function or arrow-function declarations`); }
    if (commentLines.length >= 15 && lines.length >= 350) { score += 8; evidence.push('Frequent implementation comments (weak signal)'); }
    if (repetitionRate > 0.22 && repeatedLines >= 18) { score += 5; evidence.push('Repeated code patterns (weak signal)'); }
    if (!evidence.length) evidence.push('No substantial multi-file AI-style pattern detected');
    return { repo, score: Math.min(score, 98), evidence, files: usable.map((file) => file.path) };
  } catch {
    return { repo, score: null, evidence: ['Source scan unavailable'] };
  }
}

function scanCacheKey(username, repos) {
  const signature = repos.map((repo) => `${repo.full_name}:${repo.updated_at}:${repo.default_branch}`).join('|');
  let hash = 2166136261;
  for (let index = 0; index < signature.length; index++) {
    hash ^= signature.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `hirelens-code-scan-v4:${username}:${(hash >>> 0).toString(36)}`;
}

function readCodeScanCache(username, repos) {
  const cached = storageRead(scanCacheKey(username, repos));
  if (!cached || Date.now() - cached.savedAt > 3 * 60 * 60 * 1000) return null;
  const repoByName = new Map(repos.map((repo) => [repo.full_name, repo]));
  return cached.results
    .filter((result) => repoByName.has(result.fullName))
    .map((result) => ({ ...result, repo: repoByName.get(result.fullName) }));
}

function writeCodeScanCache(username, repos, results) {
  storageWrite(scanCacheKey(username, repos), {
    savedAt: Date.now(),
    results: results.filter((result) => result.score !== null || result.evidence[0] !== 'Source scan unavailable').map(({ repo, score, evidence, files }) => ({
      fullName: repo.full_name,
      score,
      evidence,
      files
    }))
  });
}

function getProviderTheme(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch {}
  const providers = [
    [/linkedin\.com$/, '#0a66c2', 'in'], [/github\.com$/, '#24292f', 'GH'],
    [/coursera\.org$/, '#0056d2', 'Co'], [/udemy\.com$/, '#a435f0', 'Ud'],
    [/edx\.org$/, '#022b40', 'edX'], [/amazonaws\.com$|aws\.amazon\.com$/, '#232f3e', 'AWS'],
    [/google\.com$|skillshop\.withgoogle\.com$/, '#4285f4', 'G'], [/microsoft\.com$/, '#5e5e5e', 'MS'],
    [/credly\.com$/, '#ff6b00', 'Cr'], [/freecodecamp\.org$/, '#0a0a23', 'fCC'],
    [/pluralsight\.com$/, '#f15b2a', 'PS']
  ];
  const match = providers.find(([pattern]) => pattern.test(host));
  return match ? { color: match[1], mark: match[2] } : { color: '#176b50', mark: host.slice(0, 2).toUpperCase() || '↗' };
}

function normalizeLinkedInUrl(value) {
  const cleaned = String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/[<>\[\]`]/g, '')
    .replace(/[),.;]+$/g, '')
    .trim();
  if (!cleaned) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    const host = url.hostname.toLowerCase();
    if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return '';
    // Profile links do not need query or fragment values, which are often tracking data.
    const path = url.pathname.replace(/\/+$/, '');
    if (!/^\/(?:in|pub|company|school)\//i.test(path)) return '';
    return `https://www.linkedin.com${path}`;
  } catch {
    return '';
  }
}

function findLinkedInUrl(profile, profileReadme) {
  const candidates = [profile.blog];
  const markdownLinks = [...profileReadme.matchAll(/\[[^\]]*linkedin[^\]]*\]\(([^)]+)\)/ig)].map((match) => match[1]);
  const bareLinks = profileReadme.match(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)*linkedin\.com\/(?:in|pub|company|school)\/[^\s<>"')\]]+/ig) || [];
  return [...candidates, ...markdownLinks, ...bareLinks].map(normalizeLinkedInUrl).find(Boolean) || '';
}

function renderLinksAndCertificates(profile, profileReadme, certificateEvidence) {
  const linkedinContent = document.querySelector('#linkedin-content');
  const candidate = findLinkedInUrl(profile, profileReadme);
  linkedinContent.replaceChildren();
  if (candidate) {
    const link = document.createElement('a');
    link.href = candidate;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = 'Open LinkedIn profile ↗';
    linkedinContent.append(link);
  } else {
    linkedinContent.textContent = 'No LinkedIn account linked.';
  }

  const list = document.querySelector('#cert-list');
  list.replaceChildren();
  const uniqueEvidence = [...new Map(certificateEvidence.map((item) => [`${item.label}|${item.url || ''}`, item])).values()];
  if (!uniqueEvidence.length) {
    const item = document.createElement('li');
    item.textContent = 'No certificate references found in the checked GitHub documentation.';
    list.append(item);
  }
  uniqueEvidence.forEach((evidence) => {
    const item = document.createElement('li');
    item.className = 'cert-item';
    const theme = getProviderTheme(evidence.url);
    item.style.setProperty('--cert-brand', theme.color);
    const mark = document.createElement('span');
    mark.className = 'cert-mark';
    mark.textContent = theme.mark;
    item.append(mark);
    const details = document.createElement('span');
    details.className = 'cert-details';
    if (evidence.url) {
      const link = document.createElement('a');
      link.href = evidence.url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.className = 'cert-link';
      link.textContent = evidence.label;
      details.append(link);
    } else {
      const label = document.createElement('strong');
      label.textContent = evidence.label;
      details.append(label);
    }
    const source = document.createElement('span');
    source.className = 'cert-source';
    source.textContent = ` — ${evidence.source}`;
    details.append(source);
    item.append(details);
    list.append(item);
  });

  const email = profile.email || profileReadme.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
  const contactContent = document.querySelector('#contact-content');
  const contactIcon = document.querySelector('#contact-icon');
  contactContent.replaceChildren();
  contactIcon.replaceChildren();
  if (email) {
    const link = document.createElement('a');
    link.href = `mailto:${email}`;
    link.textContent = email;
    contactContent.append(link);
    if (/@gmail\.com$/i.test(email)) {
      const logo = document.createElement('img');
      logo.src = 'https://www.gstatic.com/images/branding/product/1x/gmail_48dp.png';
      logo.alt = 'Gmail';
      logo.className = 'gmail-logo';
      contactIcon.append(logo);
    } else {
      contactIcon.textContent = '✉';
    }
  } else {
    contactContent.textContent = 'No public email listed on GitHub.';
    contactIcon.textContent = '✉';
  }
}

function findCertificateEvidence(readme, source, repoUrl) {
  const evidence = [];
  const terms = /\b(certificates?|certifications?|credential|coursera|udemy|edx|pluralsight|freecodecamp|linkedin learning|aws certified|google certified|microsoft certified)\b/i;
  for (const line of readme.split(/\r?\n/)) {
    if (!terms.test(line)) continue;
    const linkMatch = line.match(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/);
    const plainUrl = line.match(/https?:\/\/[^\s)>\]]+/);
    const label = linkMatch?.[1] || line.replace(/^\s*[-*#>\s]+/, '').slice(0, 140);
    const url = linkMatch?.[2] || plainUrl?.[0]?.replace(/[.,;]+$/, '') || repoUrl;
    if (label) evidence.push({ label, url, source });
  }
  return evidence;
}

function renderRepos(element, repos, emptyMessage) {
  element.replaceChildren();
  if (!repos.length) {
    const card = document.createElement('article');
    card.className = 'repo-card';
    const title = document.createElement('h3');
    title.textContent = 'Nothing to show yet';
    const summary = document.createElement('p');
    summary.textContent = emptyMessage;
    card.append(title, summary);
    element.append(card);
    return;
  }

  repos.forEach((repo) => {
    const card = document.createElement('article');
    card.className = 'repo-card';
    const title = document.createElement('h3');
    const link = document.createElement('a');
    link.href = repo.html_url;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = repo.name;
    title.append(link);
    const summary = document.createElement('p');
    summary.textContent = repo.description || 'No repository description provided.';
    const reason = document.createElement('p');
    reason.className = 'repo-reason';
    reason.textContent = repo.analysisReason || '';
    const meta = document.createElement('div');
    meta.className = 'repo-meta';
    [repo.language || 'No language', `★ ${repo.stargazers_count}`, `Updated ${new Date(repo.updated_at).toLocaleDateString()}`]
      .forEach((value) => {
        const span = document.createElement('span');
        span.textContent = value;
        meta.append(span);
      });
    card.append(title, summary, reason, meta);
    element.append(card);
  });
}

async function loadProfile(username) {
  document.body.classList.add('has-results', 'loading');
  text(document.querySelector('#analysis-status'), 'Loading public GitHub data…');
  text(document.querySelector('#loading-title'), 'Finding the profile');
  text(document.querySelector('#loading-detail'), 'Getting public GitHub information ready for review…');
  text(document.querySelector('#profile-name'), username);
  text(document.querySelector('#profile-handle'), 'Loading profile details…');
  document.querySelector('#complete-row').replaceChildren();
  document.querySelector('#incomplete-row').replaceChildren();
  document.querySelector('#ai-evidence-list').replaceChildren();
  document.querySelector('#github-link').href = `https://github.com/${encodeURIComponent(username)}`;
  history.replaceState({}, '', `${location.pathname}?user=${encodeURIComponent(username)}`);

  const avatar = document.querySelector('#avatar');
  avatar.src = '';
  try {
    const [profile, repositories] = await Promise.all([
      githubGet(`/users/${encodeURIComponent(username)}`),
      githubGet(`/users/${encodeURIComponent(username)}/repos?type=owner&sort=updated&per_page=100`)
    ]);

    text(document.querySelector('#profile-name'), profile.name || profile.login);
    text(document.querySelector('#profile-handle'), profile.bio || '');
    avatar.src = profile.avatar_url;
    avatar.alt = `${profile.login}'s GitHub profile picture`;
    text(document.querySelector('#stat-repos'), `Public repos ${profile.public_repos}`);
    text(document.querySelector('#stat-followers'), `Followers ${profile.followers}`);
    text(document.querySelector('#stat-following'), `Following ${profile.following}`);
    text(document.querySelector('#stat-joined'), `Joined ${new Date(profile.created_at).getFullYear()}`);

    text(document.querySelector('#loading-title'), 'Reviewing public source code');
    text(document.querySelector('#loading-detail'), 'Checking project files and preparing repository signals…');
    const publicProjects = repositories.filter((repo) => !repo.fork && !repo.archived && repo.name.toLowerCase() !== profile.login.toLowerCase());
    const readmes = await mapWithLimit(publicProjects, 6, (repo) => getReadme(repo));
    const cachedCodeResults = readCodeScanCache(profile.login, publicProjects) || [];
    const cachedNames = new Set(cachedCodeResults.map((result) => result.repo.full_name));
    const notYetScanned = publicProjects.filter((repo) => !cachedNames.has(repo.full_name));
    const scanBudget = githubRateLimitRemaining === null
      ? 20
      : Math.max(0, githubRateLimitRemaining - 5);
    const codeCandidates = notYetScanned.slice(0, scanBudget);
    const freshCodeResults = await mapWithLimit(codeCandidates, 3, (repo) => scanRepositoryCode(repo));
    const codeResults = [...cachedCodeResults, ...freshCodeResults];
    if (freshCodeResults.length) writeCodeScanCache(profile.login, publicProjects, codeResults);
    const enriched = publicProjects.map((repo, index) => analyzeRepository(repo, readmes[index]));
    const complete = enriched.filter((repo) => repo.complete);
    const incomplete = enriched.filter((repo) => !repo.complete);

    renderRepos(document.querySelector('#complete-row'), complete, 'No public repositories met the current completion signals (description and a substantial README).');
    renderRepos(document.querySelector('#incomplete-row'), incomplete, 'No other public repositories were found.');

    const scannedCode = codeResults.filter((result) => result.score !== null);
    const unscannedRepos = Math.max(0, publicProjects.length - codeResults.length);
    const aiBracket = scannedCode.filter((result) => result.score > 75).sort((a, b) => b.score - a.score);
    const percent = scannedCode.length ? Math.round((aiBracket.length / scannedCode.length) * 100) : 0;
    document.querySelector('#ai-chart').style.background = `conic-gradient(#7658c8 0 ${percent}%, #e4e0ee ${percent}% 100%)`;
    text(document.querySelector('#ai-percent'), scannedCode.length ? `${percent}%` : '—');
    text(document.querySelector('#ai-count'), `${aiBracket.length} of ${scannedCode.length} scanned repos`);
    text(document.querySelector('#ai-unknown'), `${codeResults.length - scannedCode.length + unscannedRepos} unknown`);
    text(document.querySelector('#ai-summary'), scannedCode.length
      ? `The source-code heuristic scanned up to 12 representative files in ${scannedCode.length} public repositories. ${aiBracket.length} scored above 75% and are placed in the AI bracket.${unscannedRepos ? ` ${unscannedRepos} more were deferred to stay within GitHub's current API budget.` : ''} Results are cached in this browser for 3 hours.`
      : githubRateLimitRemaining === 0
        ? `${rateLimitMessage()} The scan will continue when GitHub's quota resets.`
        : 'No source code could be scanned. The repositories may not contain supported source files, or GitHub may have temporarily limited API access.');
    const aiEvidenceList = document.querySelector('#ai-evidence-list');
    aiEvidenceList.replaceChildren();
    if (!scannedCode.length) {
      const item = document.createElement('li');
      item.textContent = 'No code-based scores are available for this profile.';
      aiEvidenceList.append(item);
    } else {
      [...scannedCode].sort((a, b) => b.score - a.score).forEach(({ repo, score, evidence }) => {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = repo.html_url;
        link.target = '_blank';
        link.rel = 'noreferrer';
        link.textContent = `${repo.name} — ${score}%${score > 75 ? ' · AI bracket' : ' · below threshold'}`;
        const signal = document.createElement('span');
        signal.className = 'ai-quote';
        signal.textContent = evidence.join(' · ');
        item.append(link, signal);
        aiEvidenceList.append(item);
      });
    }
    text(document.querySelector('#repo-summary'), `${complete.length} repositories show stronger completion signals; ${incomplete.length} have fewer signals or describe work in progress. A README, usage guidance, license, description, and project link inform this grouping. It is an estimate, not a verdict on project quality.`);
    text(document.querySelector('#analysis-status'), `Analyzed ${enriched.length} non-fork, non-archived public repositories${githubRateLimitRemaining === null ? '' : ` · GitHub API requests remaining: ${githubRateLimitRemaining}`}`);

    const profileRepo = repositories.find((repo) => repo.name.toLowerCase() === profile.login.toLowerCase());
    text(document.querySelector('#loading-title'), 'Finishing the profile review');
    text(document.querySelector('#loading-detail'), 'Checking public links and credential references…');
    const profileReadme = await getReadme(profileRepo);
    const certificateRepoPattern = /\b(certificates?|certifications?|credentials?|coursework|learning)\b/i;
    const likelyCredentialRepos = enriched.filter((repo) => certificateRepoPattern.test(`${repo.name} ${repo.description || ''} ${repo.topics.join(' ')}`)).slice(0, 8);
    const evidence = [
      ...findCertificateEvidence(profileReadme, `${profile.login}/${profile.login} profile README`, `https://github.com/${profile.login}/${profile.login}`),
      ...likelyCredentialRepos.flatMap((repo) => findCertificateEvidence(repo.readme, repo.full_name, repo.html_url)),
      ...likelyCredentialRepos.map((repo) => ({ label: repo.name, url: repo.html_url, source: 'Repository name or description (possible credential record)' }))
    ];
    renderLinksAndCertificates(profile, profileReadme, evidence);
  } catch (fetchError) {
    error.textContent = fetchError.message;
    error.style.display = 'block';
    renderRepos(document.querySelector('#complete-row'), [], 'GitHub data could not be loaded for this search.');
    renderRepos(document.querySelector('#incomplete-row'), [], 'Try the search again after GitHub is available.');
    text(document.querySelector('#analysis-status'), 'Could not load profile');
  } finally {
    document.body.classList.remove('loading');
    document.querySelector('#analysis').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const username = getUsername(input.value);
  if (!username) {
    error.textContent = 'Enter a valid GitHub username or github.com profile/repository URL.';
    error.style.display = 'block';
    input.focus();
    return;
  }
  error.style.display = 'none';
  loadProfile(username);
});

document.querySelectorAll('[data-scroll]').forEach((button) => {
  button.addEventListener('click', () => {
    const row = document.getElementById(button.dataset.scroll);
    row.scrollBy({ left: Number(button.dataset.dir) * row.clientWidth * 0.8, behavior: 'smooth' });
  });
});

const requestedUser = new URLSearchParams(location.search).get('user');
if (requestedUser) {
  input.value = requestedUser;
  loadProfile(requestedUser);
}
