import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { addOverviewLink, adfToMarkdown, markdownToAdf } from './adf';

const sample = [
  '# 작업개요',
  '',
  '- 요약: 멤버십 연동 설정 API 연동',
  '- 기획서: [멤버십 연동 설정](https://example.com/a)',
  '  - [모달](https://example.com/a#modal)',
  '',
  '----',
  '',
  '# 상세내용(참고용)',
  '',
  '## 작업 범위',
  '- 키 발급 연동',
].join('\n');

test('heading, bullet 중첩, rule, link 변환', () => {
  const { content } = markdownToAdf(sample) as { content: any[] };
  assert.deepEqual(
    content.map((n) => n.type),
    ['heading', 'bulletList', 'rule', 'heading', 'heading', 'bulletList']
  );
  assert.equal(content[0].attrs.level, 1);
  assert.equal(content[4].attrs.level, 2);

  const items = content[1].content;
  assert.equal(items.length, 2);
  // 두 번째 항목 안에 하위 목록
  assert.equal(items[1].content[1].type, 'bulletList');
  const link = items[1].content[0].content[1];
  assert.equal(link.marks[0].attrs.href, 'https://example.com/a');
  assert.equal(link.text, '멤버십 연동 설정');
});

test('맨 URL 은 링크로 변환', () => {
  const { content } = markdownToAdf('- 쓰레드: https://slack.com/x') as {
    content: any[];
  };
  const node = content[0].content[0].content[0].content[1];
  assert.equal(node.marks[0].attrs.href, 'https://slack.com/x');
});

test('adfToMarkdown 은 markdownToAdf 의 역변환', () => {
  const round = markdownToAdf(adfToMarkdown(markdownToAdf(sample)));
  assert.deepEqual(round, markdownToAdf(sample));
});

test('addOverviewLink 는 디바이더 위에 링크를 추가', () => {
  const out = addOverviewLink(sample, 'Slack 쓰레드', 'https://slack.com/t');
  const lines = out.split('\n');
  const dividerAt = lines.indexOf('----');
  assert.equal(lines[dividerAt - 2], '- Slack 쓰레드: https://slack.com/t');
});

test('addOverviewLink 는 형식이 없으면 맨 아래에 추가', () => {
  assert.equal(
    addOverviewLink('본문', '원문', 'https://a.com'),
    '본문\n\n- 원문: https://a.com'
  );
});
