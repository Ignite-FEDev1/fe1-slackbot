/**
 * Jira description 서식 변환.
 * Jira Cloud REST API v3 는 ADF(Atlassian Document Format) JSON 만 서식으로 인식하므로
 * markdown 문자열을 그대로 보내면 제목·목록·링크가 깨진다.
 *
 * 지원 문법
 * - `# 제목`, `## 제목`, `### 제목` → heading
 * - `- 항목` (하위 항목은 공백 2칸 들여쓰기) → bulletList 중첩
 * - `----`, `---` → rule (디바이더)
 * - `[텍스트](URL)`, 맨 URL → link
 * - 그 외 줄 → paragraph
 */

type AdfNode = Record<string, unknown>;

const OVERVIEW_HEADING = '# 작업개요';
const DIVIDER = '----';

const LINK_PATTERN = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)]+)/g;

const linkMark = (href: string) => [{ type: 'link', attrs: { href } }];

// 한 줄의 인라인 요소(링크) 변환
const toInline = (text: string): AdfNode[] => {
  const nodes: AdfNode[] = [];
  let last = 0;

  for (const m of text.matchAll(LINK_PATTERN)) {
    const index = m.index ?? 0;
    if (index > last) {
      nodes.push({ type: 'text', text: text.slice(last, index) });
    }
    const label = m[1] ?? m[3];
    const href = m[2] ?? m[3];
    nodes.push({ type: 'text', text: label, marks: linkMark(href) });
    last = index + m[0].length;
  }

  if (last < text.length) {
    nodes.push({ type: 'text', text: text.slice(last) });
  }
  return nodes;
};

const BULLET_PATTERN = /^(\s*)[-*]\s+(.*)$/;
const HEADING_PATTERN = /^(#{1,3})\s+(.*)$/;
const RULE_PATTERN = /^-{3,}$/;

interface BulletItem {
  depth: number;
  text: string;
}

// 들여쓰기 깊이가 있는 불릿 목록을 중첩 bulletList 로 변환
const buildBulletList = (items: BulletItem[]): AdfNode => {
  const root: AdfNode = { type: 'bulletList', content: [] };
  // stack[d] = depth d 의 bulletList
  const stack: AdfNode[] = [root];

  for (const item of items) {
    // 첫 항목은 항상 최상위, 이후는 바로 위 단계보다 한 단계까지만 깊어질 수 있음
    const isFirst = (root.content as AdfNode[]).length === 0;
    const depth = isFirst ? 0 : Math.min(item.depth, stack.length);
    stack.length = Math.min(stack.length, depth + 1);

    if (depth === stack.length) {
      // 부모 listItem 아래에 새 하위 bulletList 생성
      const parentList = stack[stack.length - 1];
      const parentItems = parentList.content as AdfNode[];
      const parentItem = parentItems[parentItems.length - 1];
      const child: AdfNode = { type: 'bulletList', content: [] };
      (parentItem.content as AdfNode[]).push(child);
      stack.push(child);
    }

    const list = stack[stack.length - 1];
    (list.content as AdfNode[]).push({
      type: 'listItem',
      content: [{ type: 'paragraph', content: toInline(item.text) }],
    });
  }
  return root;
};

export const markdownToAdf = (markdown: string) => {
  const content: AdfNode[] = [];
  let bullets: BulletItem[] = [];

  const flushBullets = () => {
    if (bullets.length === 0) return;
    content.push(buildBulletList(bullets));
    bullets = [];
  };

  for (const raw of markdown.split('\n')) {
    const line = raw.trimEnd();
    const trimmed = line.trim();

    const bullet = BULLET_PATTERN.exec(line);
    // `---` 는 불릿이 아니라 디바이더
    if (bullet && !RULE_PATTERN.test(trimmed)) {
      bullets.push({
        depth: Math.floor(bullet[1].replace(/\t/g, '  ').length / 2),
        text: bullet[2],
      });
      continue;
    }
    flushBullets();

    if (!trimmed) continue;

    if (RULE_PATTERN.test(trimmed)) {
      content.push({ type: 'rule' });
      continue;
    }

    const heading = HEADING_PATTERN.exec(trimmed);
    if (heading) {
      content.push({
        type: 'heading',
        attrs: { level: heading[1].length },
        content: toInline(heading[2]),
      });
      continue;
    }

    content.push({ type: 'paragraph', content: toInline(trimmed) });
  }
  flushBullets();

  if (content.length === 0) {
    content.push({ type: 'paragraph', content: [] });
  }
  return { type: 'doc', version: 1, content };
};

// ─── ADF → markdown (수정 모달 초기값용) ──────────────────────────

const inlineToText = (nodes: AdfNode[] = []): string =>
  nodes
    .map((n) => {
      if (n.type === 'hardBreak') return '\n';
      const text = (n.text as string) ?? '';
      const href = (
        (n.marks as Array<{ type: string; attrs?: { href?: string } }>) ?? []
      ).find((m) => m.type === 'link')?.attrs?.href;
      if (!href) return text;
      return text === href ? text : `[${text}](${href})`;
    })
    .join('');

const listToLines = (list: AdfNode, depth: number): string[] =>
  ((list.content as AdfNode[]) ?? []).flatMap((item) => {
    const lines: string[] = [];
    for (const child of (item.content as AdfNode[]) ?? []) {
      if (child.type === 'paragraph') {
        lines.push(
          `${'  '.repeat(depth)}- ${inlineToText(child.content as AdfNode[])}`
        );
      } else if (child.type === 'bulletList' || child.type === 'orderedList') {
        lines.push(...listToLines(child, depth + 1));
      }
    }
    return lines;
  });

export const adfToMarkdown = (adf: any): string => {
  if (!adf?.content) return '';
  const blocks: string[] = [];

  for (const block of adf.content as AdfNode[]) {
    switch (block.type) {
      case 'heading': {
        const level = (block.attrs as { level: number }).level;
        blocks.push(
          `${'#'.repeat(level)} ${inlineToText(block.content as AdfNode[])}`
        );
        break;
      }
      case 'bulletList':
      case 'orderedList':
        blocks.push(listToLines(block, 0).join('\n'));
        break;
      case 'rule':
        blocks.push(DIVIDER);
        break;
      default:
        blocks.push(inlineToText(block.content as AdfNode[]));
    }
  }
  return blocks.join('\n\n');
};

// ─── 링크 삽입 ────────────────────────────────────────────────────

/**
 * 출처 링크(Slack 쓰레드, 원문 URL)를 `# 작업개요` 의 마지막 항목으로 추가.
 * 디바이더가 없는 초안(사용자가 형식을 지운 경우)은 맨 아래에 추가.
 */
export const addOverviewLink = (
  description: string,
  label: string,
  url: string
): string => {
  const linkLine = `- ${label}: ${url}`;
  const lines = description.split('\n');
  const dividerIndex = lines.findIndex((l) => RULE_PATTERN.test(l.trim()));
  const hasOverview = lines.some((l) => l.trim() === OVERVIEW_HEADING);

  if (dividerIndex === -1 || !hasOverview) {
    return `${description.trimEnd()}\n\n${linkLine}`;
  }

  const head = lines.slice(0, dividerIndex).join('\n').trimEnd();
  const tail = lines.slice(dividerIndex).join('\n');
  return `${head}\n${linkLine}\n\n${tail}`;
};
