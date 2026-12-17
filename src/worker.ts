import { WebClient } from '@slack/web-api';
import {
  DAILY_SCRUM_CHANNEL,
  MONTHLY_REPORT_CHANNELS,
  SLACK_JIRA_USER_MAP,
  SLACK_USER_NAMES,
} from './constant';
import { getJiraCredsByAccountId } from './db';
import { addOverviewLink } from './jira/adf';
import { createFehgTask, CreatedIssue } from './jira/createIssue';
import { updateIssue } from './jira/updateIssue';
import { getActiveEpics } from './jira/epics';
import {
  summarizeMonthlyAchievements,
  summarizeMonthlyJiraExecution,
  summarizeMonthlyRegrets,
  summarizeTeammateInteractions,
  summarizeThreadForBatchTicket,
  summarizeThreadToTicket,
  summarizeWeeklyReport,
  SummarizeContext,
} from './llm/summarize';
import {
  fetchTeammateInteractions,
  type InteractionMessage,
} from './teammateFetchers';
import {
  buildCreateTicketModalView,
  getSlackDisplayName,
} from './commands/createTicket';
import {
  buildBatchTicketModalView,
  getDefaultTeamSlackIds,
} from './commands/batchTicket';
import {
  buildKstMonthRange,
  fetchConfluenceMonthlyPages,
  fetchFE1WeeklyForUser,
  fetchJiraMonthlyIssues,
  fetchSlackMultiChannel,
  type ConfluencePage,
  type FE1WeeklyEntry,
  type GitlabMR,
  type JiraIssue,
  type SlackUserMessage,
} from './monthlyFetchers';
import { fetchThreadMessages } from './slack/thread';
import {
  buildKstWeekRange,
  fetchDailyScrumWeeklyReplies,
  fetchJiraNextWeekIssues,
  type DailyScrumReply,
  type NextWeekJiraIssue,
} from './weeklyFetchers';

const client = new WebClient(process.env.SLACK_BOT_TOKEN);

/**
 * Slack 쓰레드 URL 생성.
 * slack.com/archives 기반 범용 딥링크 (워크스페이스 도메인 불필요)
 */
const getSlackThreadUrl = (channel: string, threadTs: string): string => {
  const tsNoDot = threadTs.replace('.', '');
  return `https://ignite0830.slack.com/archives/${channel}/p${tsNoDot}`;
};

export interface CreateTicketWorkerPayload {
  type: 'create_ticket_work';
  channel: string;
  threadTs: string;
  triggerUserId: string;
  title: string;
  description: string;
  assigneeSlackId: string;
  epicKey: string;
  startDate?: string;
  endDate?: string;
  estimate?: string;
}

export interface BatchTicketWorkerPayload {
  type: 'batch_ticket_work';
  channel: string;
  threadTs: string;
  triggerUserId: string;
  title: string;
  description: string;
  selectedUsers: string[];
  epicKey: string;
  startDate?: string;
  endDate?: string;
  estimate?: string;
}

export interface RegenerateWorkerPayload {
  type: 'regenerate_summary_work';
  viewId: string;
  channel: string;
  threadTs: string;
  triggerUserId: string;
  assigneeUserId: string;
  instructions: string;
  selectedEpicKey?: string;
  startDate?: string;
  endDate?: string;
  estimate?: string;
}

export interface BatchTicketBulkUpdateWorkerPayload {
  type: 'batch_ticket_bulk_update_work';
  channel: string;
  threadTs: string;
  triggerUserId: string;
  ticketKeys: string[];
  title?: string;
  description?: string;
  startDate?: string;
  endDate?: string;
  estimate?: string;
}

export interface CreateDeployRoomWorkerPayload {
  type: 'create_deploy_room_work';
  channel: string;
  threadTs: string;
  triggerUserId: string;
  title: string;
  templateId: string;
  deployType: string;
  deployDate: string;
  confluencePageUrl?: string;
}

export interface ExtCreateTicketWorkerPayload {
  type: 'ext_create_ticket_work';
  title: string;
  description: string;
  assigneeSlackId: string;
  epicKey: string;
  startDate?: string;
  endDate?: string;
  estimate?: string;
  sourceUrl?: string;
  slackChannel?: string;
}

export interface ExtBatchTicketWorkerPayload {
  type: 'ext_batch_ticket_work';
  title: string;
  description: string;
  selectedUsers: string[];
  epicKey: string;
  startDate?: string;
  endDate?: string;
  estimate?: string;
  sourceUrl?: string;
}

export interface MonthlyReportWorkerPayload {
  type: 'monthly_report_work';
  triggerUserId: string;
  yearMonth: string; // "2026-04"
}

export interface WeeklyReportWorkerPayload {
  type: 'weekly_report_work';
  triggerUserId: string;
  /** 한 일 주의 월요일 'YYYY-MM-DD' (UI 에서 선택값) */
  weekMonday: string;
}

export interface WithTeammatesWorkerPayload {
  type: 'with_teammates_work';
  triggerUserId: string;
  yearMonth: string; // "2026-04"
}

/** 단일 티켓 모달 초기 LLM 요약 + 모달 update */
export interface InitTicketModalWorkerPayload {
  type: 'init_ticket_modal_work';
  viewId: string;
  channel: string;
  threadTs: string;
  triggerUserId: string;
}

/** 배치 티켓 모달 초기 LLM 요약 + 모달 update */
export interface InitBatchTicketModalWorkerPayload {
  type: 'init_batch_ticket_modal_work';
  viewId: string;
  channel: string;
  threadTs: string;
  triggerUserId: string;
}

export type WorkerPayload =
  | CreateTicketWorkerPayload
  | BatchTicketWorkerPayload
  | RegenerateWorkerPayload
  | BatchTicketBulkUpdateWorkerPayload
  | CreateDeployRoomWorkerPayload
  | ExtCreateTicketWorkerPayload
  | ExtBatchTicketWorkerPayload
  | MonthlyReportWorkerPayload
  | WeeklyReportWorkerPayload
  | WithTeammatesWorkerPayload
  | InitTicketModalWorkerPayload
  | InitBatchTicketModalWorkerPayload;

type WorkerHandlers = {
  [K in WorkerPayload['type']]: (
    p: Extract<WorkerPayload, { type: K }>,
  ) => Promise<void>;
};

// 실제 dispatch (WORKER_HANDLERS / WORKER_TYPES / handleWorker) 는 파일 끝에서 정의.
// handler 함수가 const arrow 라 hoisting 안 됨 → 정의 후 참조해야 TDZ 회피.

const handleCreateTicketWork = async (p: CreateTicketWorkerPayload) => {
  const assigneeAccountId = SLACK_JIRA_USER_MAP[p.assigneeSlackId] || undefined;

  // 담당자의 Jira 인증정보를 Supabase에서 조회 → 해당 인증으로 생성하면 보고자=담당자
  let jiraAuth: { email: string; apiToken: string } | undefined;
  if (assigneeAccountId) {
    try {
      const creds = await getJiraCredsByAccountId(assigneeAccountId);
      if (creds?.igniteJiraEmail && creds?.igniteJiraApiToken) {
        jiraAuth = {
          email: creds.igniteJiraEmail,
          apiToken: creds.igniteJiraApiToken,
        };
      }
    } catch (e) {
      console.error(
        '[worker] Supabase 인증 조회 실패, 기본 인증으로 fallback:',
        e,
      );
    }
  }

  // Slack 쓰레드 링크를 작업개요에 추가
  const threadUrl = getSlackThreadUrl(p.channel, p.threadTs);
  const descWithLink = addOverviewLink(p.description, 'Slack 쓰레드', threadUrl);

  const created = await createFehgTask({
    summary: p.title,
    description: descWithLink,
    assigneeAccountId,
    epicKey: p.epicKey,
    startDate: p.startDate,
    dueDate: p.endDate,
    originalEstimate: p.estimate,
    jiraAuth,
  });

  if (!p.channel || !p.threadTs) return;

  if (created) {
    const creatorMention = p.triggerUserId ? `<@${p.triggerUserId}>` : '누군가';
    const assigneeMention = p.assigneeSlackId
      ? `<@${p.assigneeSlackId}>`
      : '미지정';

    // 시작일/종료일/추정치 정보 조합
    const detailParts: string[] = [];
    if (p.startDate && p.endDate) {
      detailParts.push(`📅 ${p.startDate} → ${p.endDate}`);
    } else if (p.startDate) {
      detailParts.push(`📅 시작: ${p.startDate}`);
    } else if (p.endDate) {
      detailParts.push(`📅 종료: ${p.endDate}`);
    }
    if (p.estimate) {
      detailParts.push(`⏱ 추정: ${p.estimate}`);
    }
    const detailLine = detailParts.length
      ? `\n${detailParts.join('  ·  ')}`
      : '';

    await client.chat.postMessage({
      channel: p.channel,
      thread_ts: p.threadTs,
      text: `✅ FEHG 티켓 생성 완료: ${created.key} ${p.title} (${created.url}) · 생성자 ${creatorMention}`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `✅ *FEHG 티켓 생성 완료*\n<${created.url}|${created.key}> · ${p.title}${detailLine}`,
          },
          accessory: {
            type: 'button',
            text: { type: 'plain_text', text: '🔗 티켓 열기' },
            url: created.url,
            action_id: 'open_created_ticket_worker',
          },
        },
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: `🧑‍💻 생성자: ${creatorMention} · 👤 담당자: ${assigneeMention}`,
            },
          ],
        },
      ],
    });
  } else {
    await client.chat.postMessage({
      channel: p.channel,
      thread_ts: p.threadTs,
      text: `❌ 티켓 생성에 실패했습니다. 로그를 확인해주세요.`,
    });
  }

  // 담당자 매핑이 없으면 DM 경고
  if (!assigneeAccountId && p.triggerUserId) {
    try {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `⚠️ Slack user \`${p.assigneeSlackId}\` 의 Jira accountId 매핑이 \`SLACK_JIRA_USER_MAP\` 에 없어서 담당자 미할당 상태로 생성되었습니다.`,
      });
    } catch {
      /* ignore */
    }
  }
};

const handleBatchTicketWork = async (p: BatchTicketWorkerPayload) => {
  // Slack 쓰레드 링크를 작업개요에 추가
  const batchThreadUrl = getSlackThreadUrl(p.channel, p.threadTs);
  const batchDescWithLink = addOverviewLink(
    p.description,
    'Slack 쓰레드',
    batchThreadUrl,
  );

  const results: Array<{
    slackUserId: string;
    created: CreatedIssue | null;
    missingMapping: boolean;
  }> = await Promise.all(
    p.selectedUsers.map(async (slackUserId) => {
      const assigneeAccountId = SLACK_JIRA_USER_MAP[slackUserId];
      if (!assigneeAccountId) {
        return { slackUserId, created: null, missingMapping: true };
      }

      // 담당자별 Jira 인증 조회
      let jiraAuth: { email: string; apiToken: string } | undefined;
      try {
        const creds = await getJiraCredsByAccountId(assigneeAccountId);
        if (creds?.igniteJiraEmail && creds?.igniteJiraApiToken) {
          jiraAuth = {
            email: creds.igniteJiraEmail,
            apiToken: creds.igniteJiraApiToken,
          };
        }
      } catch {
        // fallback to default auth
      }

      const created = await createFehgTask({
        summary: p.title,
        description: batchDescWithLink,
        assigneeAccountId,
        epicKey: p.epicKey,
        startDate: p.startDate || undefined,
        dueDate: p.endDate || undefined,
        originalEstimate: p.estimate || undefined,
        jiraAuth,
      });
      return { slackUserId, created, missingMapping: false };
    }),
  );

  if (!p.channel || !p.threadTs) return;

  const creatorMention = p.triggerUserId ? `<@${p.triggerUserId}>` : '누군가';
  const successLines = results
    .filter((r) => r.created)
    .map(
      (r) => `• <@${r.slackUserId}> → <${r.created!.url}|${r.created!.key}>`,
    );
  const failureLines = results
    .filter((r) => !r.created)
    .map((r) =>
      r.missingMapping
        ? `• <@${r.slackUserId}> → ⚠️ Jira 매핑 없음 (SLACK_JIRA_USER_MAP 확인)`
        : `• <@${r.slackUserId}> → ❌ 생성 실패`,
    );

  const successCount = successLines.length;
  const failCount = failureLines.length;

  // 시작일/종료일/추정치 정보 조합
  const batchDetailParts: string[] = [];
  if (p.startDate && p.endDate) {
    batchDetailParts.push(`📅 ${p.startDate} → ${p.endDate}`);
  } else if (p.startDate) {
    batchDetailParts.push(`📅 시작: ${p.startDate}`);
  } else if (p.endDate) {
    batchDetailParts.push(`📅 종료: ${p.endDate}`);
  }
  if (p.estimate) {
    batchDetailParts.push(`⏱ 추정: ${p.estimate}`);
  }
  const batchDetailLine = batchDetailParts.length
    ? batchDetailParts.join('  ·  ')
    : '';

  const summaryText = [
    `*📦 배치 티켓 생성 결과*  ·  성공 ${successCount} / 실패 ${failCount}`,
    `*제목*: ${p.title}`,
    batchDetailLine,
    '',
    successLines.length ? successLines.join('\n') : '_성공한 티켓 없음_',
    failureLines.length ? '\n*⚠️ 실패*\n' + failureLines.join('\n') : '',
  ]
    .filter(Boolean)
    .join('\n');

  // 성공한 티켓 키 목록을 metadata 에 저장 → 일괄 변경 시 사용
  const successTicketKeys = results
    .filter((r) => r.created)
    .map((r) => r.created!.key);

  await client.chat.postMessage({
    channel: p.channel,
    thread_ts: p.threadTs,
    text: `배치 티켓 생성 결과: 성공 ${successCount} / 실패 ${failCount} · 생성자 ${creatorMention}`,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: summaryText },
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `🧑‍💻 생성자: ${creatorMention}` }],
      },
    ],
    metadata: {
      event_type: 'batch_ticket_result',
      event_payload: {
        ticket_keys: successTicketKeys.join(','),
      },
    },
  });
};

/**
 * 재요약 worker: LLM 호출 → 모달 업데이트
 */
const handleRegenerateSummary = async (p: RegenerateWorkerPayload) => {
  try {
    // 담당자 이름 조회
    let assigneeName = p.assigneeUserId;
    try {
      const info = await client.users.info({ user: p.assigneeUserId });
      assigneeName =
        info.user?.profile?.display_name ||
        info.user?.real_name ||
        p.assigneeUserId;
    } catch {
      /* fallback to userId */
    }

    const [messages, epics] = await Promise.all([
      fetchThreadMessages(client, p.channel, p.threadTs),
      getActiveEpics(),
    ]);

    const ctx: SummarizeContext = {
      assigneeName,
      instructions: p.instructions || undefined,
    };
    const draft = await summarizeThreadToTicket(messages, ctx);

    const epicOptions = epics.slice(0, 100).map((e) => ({
      text: {
        type: 'plain_text' as const,
        text: `${e.key} ${e.summary}`.slice(0, 75),
      },
      value: e.key,
    }));
    const initialEpic =
      p.selectedEpicKey &&
      epicOptions.find((o) => o.value === p.selectedEpicKey)
        ? epicOptions.find((o) => o.value === p.selectedEpicKey)!
        : undefined;

    const metadata = {
      channel: p.channel,
      threadTs: p.threadTs,
      triggerUserId: p.triggerUserId,
    };
    const blocks: any[] = [];

    // 1. 담당자
    blocks.push({
      type: 'input',
      block_id: 'assignee_block',
      label: { type: 'plain_text', text: '담당자' },
      element: {
        type: 'users_select',
        action_id: 'assignee',
        initial_user: p.assigneeUserId,
      },
    });
    // 2. 제목
    blocks.push({
      type: 'input',
      block_id: 'title_block',
      label: { type: 'plain_text', text: '제목' },
      element: {
        type: 'plain_text_input',
        action_id: 'title',
        initial_value: draft?.title ?? '',
        max_length: 250,
      },
    });
    // 3. 본문
    blocks.push({
      type: 'input',
      block_id: 'description_block',
      label: { type: 'plain_text', text: '본문' },
      element: {
        type: 'plain_text_input',
        action_id: 'description',
        multiline: true,
        initial_value: draft?.description ?? '',
      },
    });
    // 4. 에픽
    if (epicOptions.length > 0) {
      blocks.push({
        type: 'input',
        block_id: 'epic_block',
        label: { type: 'plain_text', text: '상위 에픽' },
        element: {
          type: 'static_select',
          action_id: 'epic',
          placeholder: { type: 'plain_text', text: '에픽 선택' },
          options: epicOptions,
          ...(initialEpic ? { initial_option: initialEpic } : {}),
        },
      });
    } else {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: '⚠️ _진행중인 FEHG 에픽을 찾지 못했습니다._',
        },
      });
    }
    // 5. 시작일
    blocks.push({
      type: 'input',
      block_id: 'start_date_block',
      optional: true,
      label: { type: 'plain_text', text: '시작일' },
      element: {
        type: 'datepicker',
        action_id: 'start_date',
        ...(p.startDate ? { initial_date: p.startDate } : {}),
        placeholder: { type: 'plain_text', text: '시작일 선택' },
      },
    });
    // 6. 종료일
    blocks.push({
      type: 'input',
      block_id: 'end_date_block',
      optional: true,
      label: { type: 'plain_text', text: '종료일' },
      element: {
        type: 'datepicker',
        action_id: 'end_date',
        ...(p.endDate ? { initial_date: p.endDate } : {}),
        placeholder: { type: 'plain_text', text: '종료일 선택' },
      },
    });
    // 7. 추정치
    blocks.push({
      type: 'input',
      block_id: 'estimate_block',
      optional: true,
      label: { type: 'plain_text', text: '최초추정치' },
      hint: {
        type: 'plain_text',
        text: '형식: 숫자 + 단위 (d=일, w=주, h=시간, m=분) 예: 3d, 1w, 1.5h',
      },
      element: {
        type: 'plain_text_input',
        action_id: 'estimate',
        initial_value: p.estimate ?? '',
        placeholder: { type: 'plain_text', text: '예: 3d' },
      },
    });
    // 8. 추가 지시사항
    blocks.push({
      type: 'input',
      block_id: 'instructions_block',
      optional: true,
      label: { type: 'plain_text', text: '추가 지시사항 (선택)' },
      hint: {
        type: 'plain_text',
        text: '예: "FE 작업만 추출", "김가빈이 해야 할 API 연동만"',
      },
      element: {
        type: 'plain_text_input',
        action_id: 'instructions',
        multiline: true,
        initial_value: p.instructions,
      },
    });
    // 9. 재요약 버튼
    blocks.push({
      type: 'actions',
      block_id: 'regenerate_block',
      elements: [
        {
          type: 'button',
          action_id: 'regenerate_summary',
          text: {
            type: 'plain_text',
            text: '🔄 담당자/지시사항 반영해 다시 요약',
          },
        },
      ],
    });
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: draft
            ? '✨ Groq 가 쓰레드 + 담당자/지시사항 기반으로 초안을 만들었습니다. 수정하거나 🔄 버튼으로 다시 요약할 수 있어요.'
            : '⚠️ LLM 요약에 실패했습니다. 직접 입력하거나 🔄 버튼으로 다시 시도하세요.',
        },
      ],
    });

    await client.views.update({
      view_id: p.viewId,
      view: {
        type: 'modal' as const,
        callback_id: 'create_ticket_modal',
        private_metadata: JSON.stringify(metadata),
        title: { type: 'plain_text' as const, text: 'FEHG 티켓 만들기' },
        submit: { type: 'plain_text' as const, text: '생성' },
        close: { type: 'plain_text' as const, text: '취소' },
        blocks,
      },
    });
  } catch (e) {
    console.error('[worker] 재요약 실패:', e);
  }
};

/**
 * 배치 티켓 일괄 변경 worker
 */
const handleBatchTicketBulkUpdateWork = async (
  p: BatchTicketBulkUpdateWorkerPayload,
) => {
  // Slack 쓰레드 링크를 작업개요에 재추가
  const threadUrl = getSlackThreadUrl(p.channel, p.threadTs);
  const descWithLink = p.description
    ? addOverviewLink(p.description, 'Slack 쓰레드', threadUrl)
    : undefined;

  const results = await Promise.all(
    p.ticketKeys.map(async (key) => {
      const success = await updateIssue({
        issueKey: key,
        summary: p.title,
        description: descWithLink,
        startDate: p.startDate,
        dueDate: p.endDate,
        originalEstimate: p.estimate,
      });
      return { key, success };
    }),
  );

  if (!p.channel || !p.threadTs) return;

  const successCount = results.filter((r) => r.success).length;
  const failCount = results.filter((r) => !r.success).length;
  const creatorMention = p.triggerUserId ? `<@${p.triggerUserId}>` : '누군가';

  const successKeys = results.filter((r) => r.success).map((r) => r.key);
  const failKeys = results.filter((r) => !r.success).map((r) => r.key);

  // 변경 내용 요약
  const changeParts: string[] = [];
  if (p.title) changeParts.push(`제목: ${p.title}`);
  if (p.startDate && p.endDate) {
    changeParts.push(`📅 ${p.startDate} → ${p.endDate}`);
  } else if (p.startDate) {
    changeParts.push(`📅 시작: ${p.startDate}`);
  } else if (p.endDate) {
    changeParts.push(`📅 종료: ${p.endDate}`);
  }
  if (p.estimate) changeParts.push(`⏱ 추정: ${p.estimate}`);

  const summaryText = [
    `*🔄 배치 티켓 일괄 변경 결과*  ·  성공 ${successCount} / 실패 ${failCount}`,
    changeParts.length ? changeParts.join('  ·  ') : '',
    '',
    successKeys.length ? `✅ ${successKeys.join(', ')}` : '_성공한 티켓 없음_',
    failKeys.length ? `❌ 실패: ${failKeys.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  await client.chat.postMessage({
    channel: p.channel,
    thread_ts: p.threadTs,
    text: `배치 티켓 일괄 변경 결과: 성공 ${successCount} / 실패 ${failCount}`,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: summaryText },
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `🧑‍💻 변경자: ${creatorMention}` }],
      },
    ],
  });
};

/**
 * 배포방 생성 worker: fe1-web API 호출 → Slack 메시지
 */
const FE1_WEB_BASE_URL = 'https://fe1-jira-sync.vercel.app';
const VERCEL_BYPASS_SECRET = process.env.VERCEL_BYPASS_SECRET || '';

const handleCreateDeployRoom = async (p: CreateDeployRoomWorkerPayload) => {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (VERCEL_BYPASS_SECRET) {
    headers['x-vercel-protection-bypass'] = VERCEL_BYPASS_SECRET;
  }

  try {
    const res = await fetch(`${FE1_WEB_BASE_URL}/api/deploy-room/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: p.title,
        templateId: p.templateId,
        deployType: p.deployType,
        deployDate: p.deployDate,
        confluencePageUrl: p.confluencePageUrl,
      }),
    });

    const data = await res.json();

    if (!res.ok || !data.success) {
      throw new Error(data.error || `API 응답: ${res.status}`);
    }

    const sessionId = data.session.id;
    const deployRoomUrl = `${FE1_WEB_BASE_URL}/deploy-room/${sessionId}`;
    const creatorMention = p.triggerUserId ? `<@${p.triggerUserId}>` : '';

    await client.chat.postMessage({
      channel: p.channel,
      ...(p.threadTs ? { thread_ts: p.threadTs } : {}),
      text: `✅ 배포방 생성 완료: ${p.title} (${deployRoomUrl})`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `✅ *배포방 생성 완료*\n<${deployRoomUrl}|${p.title}>`,
          },
          accessory: {
            type: 'button',
            text: { type: 'plain_text', text: '🔗 배포방 열기' },
            url: deployRoomUrl,
            action_id: 'open_deploy_room',
          },
        },
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: `📅 배포일: ${p.deployDate}  ·  🧑‍💻 생성자: ${creatorMention}`,
            },
          ],
        },
      ],
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[worker] 배포방 생성 실패:', e);

    await client.chat.postMessage({
      channel: p.channel,
      ...(p.threadTs ? { thread_ts: p.threadTs } : {}),
      text: `❌ 배포방 생성 실패: ${msg}`,
    });
  }
};

/**
 * Chrome Extension 등 외부 클라이언트에서 요청한 티켓 생성 worker.
 * Slack 쓰레드 대신 sourceUrl 을 description 에 추가한다.
 */
const handleExtCreateTicketWork = async (p: ExtCreateTicketWorkerPayload) => {
  const assigneeAccountId = p.assigneeSlackId
    ? SLACK_JIRA_USER_MAP[p.assigneeSlackId] || undefined
    : undefined;

  let jiraAuth: { email: string; apiToken: string } | undefined;
  if (assigneeAccountId) {
    try {
      const creds = await getJiraCredsByAccountId(assigneeAccountId);
      if (creds?.igniteJiraEmail && creds?.igniteJiraApiToken) {
        jiraAuth = {
          email: creds.igniteJiraEmail,
          apiToken: creds.igniteJiraApiToken,
        };
      }
    } catch (e) {
      console.error(
        '[worker] Supabase 인증 조회 실패, 기본 인증으로 fallback:',
        e,
      );
    }
  }

  // sourceUrl 이 있으면 작업개요에 추가
  const descWithLink = p.sourceUrl
    ? addOverviewLink(p.description, '원문', p.sourceUrl)
    : p.description;

  const created = await createFehgTask({
    summary: p.title,
    description: descWithLink,
    assigneeAccountId,
    epicKey: p.epicKey,
    startDate: p.startDate,
    dueDate: p.endDate,
    originalEstimate: p.estimate,
    jiraAuth,
  });

  // Slack 채널이 지정되어 있으면 결과 알림
  const notifyChannel = p.slackChannel || process.env.EXT_NOTIFY_SLACK_CHANNEL;
  if (!notifyChannel) return;

  if (created) {
    const assigneeMention = p.assigneeSlackId
      ? `<@${p.assigneeSlackId}>`
      : '미지정';
    const detailParts: string[] = [];
    if (p.startDate && p.endDate) {
      detailParts.push(`📅 ${p.startDate} → ${p.endDate}`);
    } else if (p.startDate) {
      detailParts.push(`📅 시작: ${p.startDate}`);
    } else if (p.endDate) {
      detailParts.push(`📅 종료: ${p.endDate}`);
    }
    if (p.estimate) {
      detailParts.push(`⏱ 추정: ${p.estimate}`);
    }
    const detailLine = detailParts.length
      ? `\n${detailParts.join('  ·  ')}`
      : '';

    await client.chat.postMessage({
      channel: notifyChannel,
      text: `✅ FEHG 티켓 생성 완료 (Extension): ${created.key} ${p.title}`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `✅ *FEHG 티켓 생성 완료* (Extension)\n<${created.url}|${created.key}> · ${p.title}${detailLine}`,
          },
          accessory: {
            type: 'button',
            text: { type: 'plain_text', text: '🔗 티켓 열기' },
            url: created.url,
            action_id: 'open_created_ticket_worker',
          },
        },
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: `👤 담당자: ${assigneeMention}${p.sourceUrl ? `  ·  🔗 <${p.sourceUrl}|원문 보기>` : ''}`,
            },
          ],
        },
      ],
    });
  } else {
    await client.chat.postMessage({
      channel: notifyChannel,
      text: `❌ Extension 티켓 생성 실패: ${p.title}`,
    });
  }
};

/**
 * Chrome Extension 등 외부 클라이언트에서 요청한 일괄 티켓 생성 worker.
 * 기존 handleBatchTicketWork 와 동일한 로직이나 Slack 쓰레드 대신 sourceUrl 사용.
 */
const handleExtBatchTicketWork = async (p: ExtBatchTicketWorkerPayload) => {
  const descWithLink = p.sourceUrl
    ? addOverviewLink(p.description, '원문', p.sourceUrl)
    : p.description;

  const results: Array<{
    slackUserId: string;
    created: CreatedIssue | null;
    missingMapping: boolean;
  }> = await Promise.all(
    p.selectedUsers.map(async (slackUserId) => {
      const assigneeAccountId = SLACK_JIRA_USER_MAP[slackUserId];
      if (!assigneeAccountId) {
        return { slackUserId, created: null, missingMapping: true };
      }

      let jiraAuth: { email: string; apiToken: string } | undefined;
      try {
        const creds = await getJiraCredsByAccountId(assigneeAccountId);
        if (creds?.igniteJiraEmail && creds?.igniteJiraApiToken) {
          jiraAuth = {
            email: creds.igniteJiraEmail,
            apiToken: creds.igniteJiraApiToken,
          };
        }
      } catch {
        // fallback to default auth
      }

      const created = await createFehgTask({
        summary: p.title,
        description: descWithLink,
        assigneeAccountId,
        epicKey: p.epicKey,
        startDate: p.startDate || undefined,
        dueDate: p.endDate || undefined,
        originalEstimate: p.estimate || undefined,
        jiraAuth,
      });
      return { slackUserId, created, missingMapping: false };
    }),
  );

  const notifyChannel = process.env.EXT_NOTIFY_SLACK_CHANNEL;
  if (!notifyChannel) return;

  const successLines = results
    .filter((r) => r.created)
    .map(
      (r) => `• <@${r.slackUserId}> → <${r.created!.url}|${r.created!.key}>`,
    );
  const failureLines = results
    .filter((r) => !r.created)
    .map((r) =>
      r.missingMapping
        ? `• <@${r.slackUserId}> → ⚠️ Jira 매핑 없음`
        : `• <@${r.slackUserId}> → ❌ 생성 실패`,
    );

  const successCount = successLines.length;
  const failCount = failureLines.length;

  const detailParts: string[] = [];
  if (p.startDate && p.endDate) {
    detailParts.push(`📅 ${p.startDate} → ${p.endDate}`);
  } else if (p.startDate) {
    detailParts.push(`📅 시작: ${p.startDate}`);
  } else if (p.endDate) {
    detailParts.push(`📅 종료: ${p.endDate}`);
  }
  if (p.estimate) {
    detailParts.push(`⏱ 추정: ${p.estimate}`);
  }
  const detailLine = detailParts.length ? detailParts.join('  ·  ') : '';

  const summaryText = [
    `*📦 배치 티켓 생성 결과* (Extension)  ·  성공 ${successCount} / 실패 ${failCount}`,
    `*제목*: ${p.title}`,
    detailLine,
    '',
    successLines.length ? successLines.join('\n') : '_성공한 티켓 없음_',
    failureLines.length ? '\n*⚠️ 실패*\n' + failureLines.join('\n') : '',
    p.sourceUrl ? `\n🔗 <${p.sourceUrl}|원문 보기>` : '',
  ]
    .filter(Boolean)
    .join('\n');

  await client.chat.postMessage({
    channel: notifyChannel,
    text: `배치 티켓 생성 결과 (Extension): 성공 ${successCount} / 실패 ${failCount}`,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: summaryText },
      },
    ],
  });
};

// Claude Sonnet 4.6 200K context, 여유 마진 확보
const MONTHLY_MAX_INPUT_CHARS = 80000;

const describeSlackChannelError = (reason: string): string => {
  switch (reason) {
    case 'not_in_channel':
      return '봇 미초대';
    case 'channel_not_found':
      return '채널 없음/삭제됨';
    case 'missing_scope':
      return '봇 권한 부족';
    default:
      return reason;
  }
};

const handleMonthlyReportWork = async (p: MonthlyReportWorkerPayload) => {
  try {
    const range = buildKstMonthRange(p.yearMonth);

    const jiraAccountId = SLACK_JIRA_USER_MAP[p.triggerUserId];

    const userInfoPromise = client.users
      .info({ user: p.triggerUserId })
      .catch(() => null);
    const credsPromise = jiraAccountId
      ? getJiraCredsByAccountId(jiraAccountId).catch(() => null)
      : Promise.resolve(null);

    const slackPromise = fetchSlackMultiChannel(
      client,
      MONTHLY_REPORT_CHANNELS,
      p.triggerUserId,
      range,
    );

    const igniteCreds = await credsPromise;
    const igniteAuth =
      igniteCreds?.igniteJiraEmail && igniteCreds?.igniteJiraApiToken
        ? {
            email: igniteCreds.igniteJiraEmail,
            token: igniteCreds.igniteJiraApiToken,
          }
        : null;

    const confluencePromise =
      jiraAccountId && igniteAuth
        ? fetchConfluenceMonthlyPages(igniteAuth, jiraAccountId, range)
        : Promise.resolve([] as ConfluencePage[]);
    // ignite 인스턴스의 FEHG 프로젝트만 조회
    const jiraPromise =
      jiraAccountId && igniteAuth
        ? fetchJiraMonthlyIssues('ignite', igniteAuth, jiraAccountId, range, [
            'FEHG',
          ])
        : Promise.resolve([] as JiraIssue[]);
    // FE1 위클리 부모 페이지에서 본인 행만 추출 (이름은 SLACK_USER_NAMES 매핑)
    const fe1WeeklyName = SLACK_USER_NAMES[p.triggerUserId];
    const fe1WeeklyPromise =
      fe1WeeklyName && igniteAuth
        ? fetchFE1WeeklyForUser(igniteAuth, fe1WeeklyName, range)
        : Promise.resolve([] as FE1WeeklyEntry[]);

    const [userInfo, slackResult, confluencePages, jiraIssues, fe1Weekly] =
      await Promise.all([
        userInfoPromise,
        slackPromise,
        confluencePromise,
        jiraPromise,
        fe1WeeklyPromise,
      ]);

    const userName =
      userInfo?.user?.profile?.display_name ||
      userInfo?.user?.real_name ||
      p.triggerUserId;

    const slackMessages = slackResult.messages;
    const failedChannels = slackResult.failedChannels;

    console.log(
      `[worker] monthly-report 수집 완료: slack=${slackMessages.length} (실패채널 ${failedChannels.length}), confluence=${confluencePages.length}, jira=${jiraIssues.length}, fe1-weekly=${fe1Weekly.length}`,
    );

    // 성과 입력: Slack + Confluence + FE1 위클리 (기존)
    const rawText = buildMonthlyInput(
      slackMessages,
      [],
      confluencePages,
      [],
      fe1Weekly,
      MONTHLY_MAX_INPUT_CHARS,
    );

    const jiraTicketsBlock = buildJiraTicketsBlock(jiraIssues);

    // 아쉬운 점 입력: 4 소스 cross-source (Jira 도 포함)
    // - status In Progress/On Hold/Backlog 등 미완료 시그널이 회고에서 핵심
    // - 위클리 "이슈/공유" + Jira status + Slack 논의 교차로 패턴 추출
    const regretsRawText = buildMonthlyInput(
      slackMessages,
      jiraIssues,
      confluencePages,
      [],
      fe1Weekly,
      MONTHLY_MAX_INPUT_CHARS,
    );

    if (!rawText.trim() && !jiraTicketsBlock.trim()) {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `📊 *${userName}의 ${p.yearMonth} 성과* — 분석 가능한 데이터 없음`,
      });
      return;
    }

    // 성과(Q코드) / 아쉬운 점(회고) / 수행(Jira 그룹핑) 세 LLM 호출 병렬
    const [achievementSummary, regretsSummary, executionSummary] =
      await Promise.all([
        rawText.trim()
          ? summarizeMonthlyAchievements(
              rawText,
              userName,
              `(Slack ${MONTHLY_REPORT_CHANNELS.length}개 + Confluence + FE1 위클리)`,
              p.yearMonth,
              {
                slackMessageCount: slackMessages.length,
                confluencePageCount: confluencePages.length,
                jiraIssueCount: jiraIssues.length,
                fe1WeeklyCount: fe1Weekly.length,
              },
            )
          : Promise.resolve(null),
        regretsRawText.trim()
          ? summarizeMonthlyRegrets(regretsRawText, userName, p.yearMonth)
          : Promise.resolve(null),
        jiraTicketsBlock.trim()
          ? summarizeMonthlyJiraExecution(jiraTicketsBlock, userName, p.yearMonth)
          : Promise.resolve(null),
      ]);

    const sections: string[] = [];
    if (achievementSummary) {
      sections.push(`# 🏆 성과 (Q코드 기반)\n\n${achievementSummary}`);
    } else if (rawText.trim()) {
      sections.push(
        '# 🏆 성과 (Q코드 기반)\n\n⚠️ LLM 요약 실패. 로그 확인 필요.',
      );
    }
    if (regretsSummary) {
      sections.push(`# 🤔 아쉬운 점 (회고)\n\n${regretsSummary}`);
    } else if (regretsRawText.trim()) {
      sections.push(
        '# 🤔 아쉬운 점 (회고)\n\n⚠️ LLM 요약 실패. 로그 확인 필요.',
      );
    }
    if (executionSummary) {
      sections.push(`# 📋 수행 (Jira 티켓)\n\n${executionSummary}`);
    } else if (jiraTicketsBlock.trim()) {
      sections.push(
        '# 📋 수행 (Jira 티켓)\n\n⚠️ LLM 요약 실패. 로그 확인 필요.',
      );
    }
    const finalSummary = sections.join('\n\n---\n\n');

    // 통계 라인
    const statsParts = [
      `Slack ${slackMessages.length}건`,
      `Confluence ${confluencePages.length}페이지`,
      `FE1 위클리 ${fe1Weekly.length}주차`,
      `Jira ${jiraIssues.length}티켓`,
    ];
    if (failedChannels.length > 0) {
      const formatted = failedChannels
        .map(
          (f) => `<#${f.channelId}> (${describeSlackChannelError(f.reason)})`,
        )
        .join(', ');
      statsParts.push(
        `⚠️ Slack ${failedChannels.length}채널 미수집: ${formatted}`,
      );
    }
    if (jiraAccountId && !igniteAuth) {
      statsParts.push('⚠️ Atlassian 인증 없음 → Confluence/Jira skip');
    }
    if (!jiraAccountId) {
      statsParts.push('⚠️ accountId 매핑 없음 → Atlassian skip');
    }
    const statsLine = `📝 수집: ${statsParts.join(' · ')}`;

    // DM 전송: 단락 경계로 동적 split
    const dmBlocks: any[] = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `📊 *${userName}의 ${p.yearMonth} 월간 성과 (멀티소스)*`,
        },
      },
      { type: 'divider' },
      ...splitForSlackBlocks(finalSummary).map((text) => ({
        type: 'section' as const,
        text: { type: 'mrkdwn' as const, text },
      })),
      { type: 'divider' },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: statsLine }],
      },
    ];

    await client.chat.postMessage({
      channel: p.triggerUserId,
      text: `${userName}의 ${p.yearMonth} 성과 (멀티소스)`,
      blocks: dmBlocks,
    });

    // 메일 발송은 ignite.co.kr 도메인 인증 후 활성화 예정
    // (Resend free tier: from=onboarding@resend.dev 는 가입자 본인 이메일에만 발송 가능)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[worker] monthly-report 실패:', msg);
    try {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `❌ 월간 성과 분석 실패: ${msg}`,
      });
    } catch {
      /* ignore */
    }
  }
};

/**
 * Jira 티켓 목록을 LLM 입력용 평면 텍스트 블록으로.
 * 각 티켓: `[KEY] (project) summary — status: ... · epic: ...`
 */
const buildJiraTicketsBlock = (issues: JiraIssue[]): string => {
  if (issues.length === 0) return '';
  const lines = issues.map((i) => {
    const epicPart = i.epicSummary ? ` · epic: ${i.epicSummary}` : '';
    return `- [${i.key}] (${i.projectName}) ${i.summary} — status: ${i.status}${epicPart}`;
  });
  return `<JIRA 티켓 (해당 월 본인 활동, ${issues.length}건)>\n${lines.join('\n')}\n</JIRA>`;
};

/**
 * 마크다운 본문을 Slack section 한도(3000자) 안의 청크로 단락 경계 기준 split.
 * 너무 길어 잘리면 마지막 청크 뒤에 알림.
 */
const splitForSlackBlocks = (body: string): string[] => {
  const SECTION_LIMIT = 2900; // 3000 한도, 안전 마진
  const HARD_CAP_CHUNKS = 12; // Slack section block ~50개 한도 안에서 충분히 여유
  const paragraphs = body.split(/\n\n+/);
  const chunks: string[] = [];
  let cur = '';
  for (const para of paragraphs) {
    const candidate = cur ? `${cur}\n\n${para}` : para;
    if (candidate.length <= SECTION_LIMIT) {
      cur = candidate;
      continue;
    }
    if (cur) chunks.push(cur);
    if (para.length <= SECTION_LIMIT) {
      cur = para;
    } else {
      // 단일 단락이 너무 길면 hard slice
      for (let i = 0; i < para.length; i += SECTION_LIMIT) {
        chunks.push(para.slice(i, i + SECTION_LIMIT));
      }
      cur = '';
    }
  }
  if (cur) chunks.push(cur);

  if (chunks.length > HARD_CAP_CHUNKS) {
    const head = chunks.slice(0, HARD_CAP_CHUNKS);
    head[HARD_CAP_CHUNKS - 1] += '\n\n_…내용이 길어 이후 부분 생략됨._';
    return head;
  }
  return chunks;
};

/**
 * 4개 소스 데이터를 LLM 입력용 단일 텍스트로 빌드.
 * 컨텍스트 한도 보호: Slack 메시지는 길이 desc 우선 선정, 최종은 시간순.
 */
const buildMonthlyInput = (
  slack: SlackUserMessage[],
  jira: JiraIssue[],
  confluence: ConfluencePage[],
  gitlab: GitlabMR[],
  fe1Weekly: FE1WeeklyEntry[],
  maxChars: number,
): string => {
  const sections: string[] = [];

  // FE1 위클리 본인 행 — 사용자가 직접 정리한 1차 자료라 최상단 배치 (LLM 우선 신뢰)
  if (fe1Weekly.length > 0) {
    const blocks = fe1Weekly.map((w) => {
      const parts: string[] = [`[${w.weekDate} 주차 | ${w.url}]`];
      if (w.done.trim()) parts.push(`<한 일>\n${w.done.trim()}\n</한 일>`);
      if (w.todo.trim()) parts.push(`<할 일>\n${w.todo.trim()}\n</할 일>`);
      if (w.issues.trim())
        parts.push(`<이슈/공유>\n${w.issues.trim()}\n</이슈/공유>`);
      return parts.join('\n');
    });
    sections.push(
      `<FE1_WEEKLY (본인 작성 위클리, ${fe1Weekly.length}주차)>\n${blocks.join('\n\n---\n\n')}\n</FE1_WEEKLY>`,
    );
  }

  // Jira 섹션
  if (jira.length > 0) {
    const lines = jira
      .slice(0, 100)
      .map(
        (i) =>
          `- [${i.key}] ${i.summary} (status: ${i.status}${i.resolved ? `, resolved: ${i.resolved}` : ''}) ${i.url}`,
      )
      .join('\n');
    sections.push(`<JIRA 티켓 (${jira.length}건)>\n${lines}\n</JIRA>`);
  }

  // Confluence 섹션
  if (confluence.length > 0) {
    const lines = confluence
      .slice(0, 50)
      .map(
        (c) =>
          `- [${c.type}] ${c.title} (space: ${c.spaceKey}, ${c.date}) ${c.url}`,
      )
      .join('\n');
    sections.push(
      `<CONFLUENCE 페이지 (${confluence.length}건)>\n${lines}\n</CONFLUENCE>`,
    );
  }

  // GitLab 섹션
  if (gitlab.length > 0) {
    const lines = gitlab
      .slice(0, 100)
      .map(
        (m) =>
          `- [${m.project}] !${m.iid} ${m.title} (state: ${m.state}${m.mergedAt ? `, merged: ${m.mergedAt}` : ''}) ${m.url}`,
      )
      .join('\n');
    sections.push(`<GITLAB MR (${gitlab.length}건)>\n${lines}\n</GITLAB>`);
  }

  // Slack 섹션 (남은 char budget 사용)
  const headerSize = sections.join('\n\n').length;
  const slackBudget = Math.max(0, maxChars - headerSize - 1000);

  const buildSlackBlock = (m: SlackUserMessage) =>
    `[${m.date} | <#${m.channelId}> | ${m.permalink}]\n${m.text}\n\n---\n\n`;

  const byLengthDesc = [...slack].sort((a, b) => b.text.length - a.text.length);
  const selected = new Set<string>();
  let used = 0;
  for (const m of byLengthDesc) {
    const block = buildSlackBlock(m);
    if (used + block.length > slackBudget) continue;
    selected.add(m.ts);
    used += block.length;
  }

  if (selected.size > 0) {
    const sorted = [...slack].sort(
      (a, b) => parseFloat(a.ts) - parseFloat(b.ts),
    );
    const slackText = sorted
      .filter((m) => selected.has(m.ts))
      .map(buildSlackBlock)
      .join('');
    const truncNote =
      selected.size < slack.length
        ? `\n(전체 ${slack.length}건 중 ${selected.size}건만 분석)\n`
        : '';
    sections.push(
      `<SLACK 메시지 (${selected.size}건)>${truncNote}\n${slackText}</SLACK>`,
    );
  }

  return sections.join('\n\n');
};

// ─── 팀원별 슬랙 소통 worker (/fe1 with) ──────────────────────────

// 팀원 1명당 LLM 입력 budget. Sonnet 200K context + 6~7명 팀원 동시 호출이라
// 한 명당 25K chars (~7K tokens) 정도면 충분.
const WITH_TEAMMATE_MAX_INPUT_CHARS = 25000;

const buildTeammateInputBlock = (
  messages: InteractionMessage[],
  budget: number,
  resolveUserName: (uid: string) => string
): { text: string; usedCount: number } => {
  if (messages.length === 0) return { text: '', usedCount: 0 };

  const buildOne = (m: InteractionMessage) =>
    `[${m.date} | <#${m.channelId}> | ${m.permalink}]\n${resolveUserName(m.userId)}: ${m.text}\n\n`;

  // 길이순 desc 로 우선 선택 → 시간순 재정렬
  const byLen = [...messages].sort((a, b) => b.text.length - a.text.length);
  const selected = new Set<string>();
  let used = 0;
  for (const m of byLen) {
    const block = buildOne(m);
    if (used + block.length > budget) continue;
    selected.add(`${m.channelId}:${m.ts}`);
    used += block.length;
  }
  if (selected.size === 0) return { text: '', usedCount: 0 };

  const sorted = [...messages].sort(
    (a, b) => parseFloat(a.ts) - parseFloat(b.ts)
  );
  const text = sorted
    .filter((m) => selected.has(`${m.channelId}:${m.ts}`))
    .map(buildOne)
    .join('');
  return { text, usedCount: selected.size };
};

const handleWithTeammatesWork = async (p: WithTeammatesWorkerPayload) => {
  try {
    const range = buildKstMonthRange(p.yearMonth);

    const userInfoPromise = client.users
      .info({ user: p.triggerUserId })
      .catch(() => null);

    const teammateIds = Object.keys(SLACK_USER_NAMES).filter(
      (uid) => uid !== p.triggerUserId
    );
    if (teammateIds.length === 0) {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `❌ 분석 대상 팀원이 없습니다. constant.ts 의 SLACK_USER_NAMES 를 확인해주세요.`,
      });
      return;
    }

    const interactionPromise = fetchTeammateInteractions(
      client,
      MONTHLY_REPORT_CHANNELS,
      p.triggerUserId,
      teammateIds,
      range
    );

    const [userInfo, interaction] = await Promise.all([
      userInfoPromise,
      interactionPromise,
    ]);

    const meName =
      userInfo?.user?.profile?.display_name ||
      userInfo?.user?.real_name ||
      p.triggerUserId;

    const resolveUserName = (uid: string): string => {
      if (uid === p.triggerUserId) return meName;
      return SLACK_USER_NAMES[uid] ?? uid;
    };

    console.log(
      `[worker] with 수집 완료: 팀원 ${teammateIds.length}명, 실패채널 ${interaction.failedChannels.length}, 총 메시지 ${Object.values(
        interaction.byTeammateId
      ).reduce((acc, arr) => acc + arr.length, 0)}건`
    );

    // 팀원별 LLM 요약 병렬 호출 (메시지 있는 팀원만)
    const summaries = await Promise.all(
      teammateIds.map(async (teammateId) => {
        const msgs = interaction.byTeammateId[teammateId] ?? [];
        const teammateName = SLACK_USER_NAMES[teammateId] ?? teammateId;
        if (msgs.length === 0) {
          return { teammateId, teammateName, count: 0, summary: null as string | null };
        }
        const { text, usedCount } = buildTeammateInputBlock(
          msgs,
          WITH_TEAMMATE_MAX_INPUT_CHARS,
          resolveUserName
        );
        const truncNote =
          usedCount < msgs.length
            ? `\n(전체 ${msgs.length}건 중 ${usedCount}건만 분석)`
            : '';
        const summary = await summarizeTeammateInteractions(
          text,
          meName,
          teammateName,
          p.yearMonth
        );
        return {
          teammateId,
          teammateName,
          count: msgs.length,
          summary: summary ? `${summary}${truncNote}` : null,
        };
      })
    );

    // 본문: 메시지 있던 팀원 우선, 그 외는 "직접 소통 내역 없음"
    const haveAny = summaries.some((s) => s.count > 0);
    if (!haveAny) {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `👥 *${meName}의 ${p.yearMonth} 팀원별 커뮤니케이션* — 직접 소통 내역 없음`,
      });
      return;
    }

    // 정렬: 메시지 많은 순
    const withMsgs = summaries.filter((s) => s.count > 0);
    withMsgs.sort((a, b) => b.count - a.count);
    const noMsgs = summaries.filter((s) => s.count === 0);

    const sections: string[] = [];
    for (const s of withMsgs) {
      const body = s.summary ?? '⚠️ LLM 요약 실패. 로그 확인 필요.';
      sections.push(`## 👤 ${s.teammateName} (${s.count}건)\n\n${body}`);
    }
    if (noMsgs.length > 0) {
      const names = noMsgs.map((s) => s.teammateName).join(', ');
      sections.push(`## 🕊 직접 소통 없음\n\n${names}`);
    }
    const finalBody = sections.join('\n\n---\n\n');

    const statsParts = [
      `팀원 ${teammateIds.length}명 분석`,
      `총 ${withMsgs.reduce((acc, s) => acc + s.count, 0)}건 상호작용`,
    ];
    if (interaction.failedChannels.length > 0) {
      const formatted = interaction.failedChannels
        .map(
          (f) => `<#${f.channelId}> (${describeSlackChannelError(f.reason)})`
        )
        .join(', ');
      statsParts.push(
        `⚠️ Slack ${interaction.failedChannels.length}채널 미수집: ${formatted}`
      );
    }
    const statsLine = `📝 수집: ${statsParts.join(' · ')}`;

    const dmBlocks: any[] = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `👥 *${meName}의 ${p.yearMonth} 팀원별 커뮤니케이션*`,
        },
      },
      { type: 'divider' },
      ...splitForSlackBlocks(finalBody).map((text) => ({
        type: 'section' as const,
        text: { type: 'mrkdwn' as const, text },
      })),
      { type: 'divider' },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: statsLine }],
      },
    ];

    await client.chat.postMessage({
      channel: p.triggerUserId,
      text: `${meName}의 ${p.yearMonth} 팀원별 커뮤니케이션`,
      blocks: dmBlocks,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[worker] with 실패:', msg);
    try {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `❌ 팀원 커뮤니케이션 분석 실패: ${msg}`,
      });
    } catch {
      /* ignore */
    }
  }
};

// ─── 위클리 리포트 worker ──────────────────────────────────────────

const WEEKLY_MAX_INPUT_CHARS = 80000;

const buildWeeklyDailyScrumBlock = (replies: DailyScrumReply[]): string => {
  if (replies.length === 0) return '';
  const lines = replies.map((r) => `[${r.dateLabel} ts=${r.ts}] ${r.text}`);
  return `<DAILY_SCRUM 본인 댓글 (${replies.length}건, 시간순)>\n${lines.join('\n\n---\n\n')}\n</DAILY_SCRUM>`;
};

const buildWeeklyJiraBlock = (issues: NextWeekJiraIssue[]): string => {
  if (issues.length === 0) return '';
  const lines = issues.map((i) => {
    const epicPart = i.epicSummary ? ` · epic: ${i.epicSummary}` : '';
    const range =
      i.startDate && i.dueDate
        ? ` · ${i.startDate} ~ ${i.dueDate}`
        : i.startDate
          ? ` · 시작 ${i.startDate}`
          : i.dueDate
            ? ` · 종료 ${i.dueDate}`
            : '';
    return `- [${i.key}] ${i.summary} — status: ${i.status}${epicPart}${range}`;
  });
  return `<JIRA 다음 주 진행 본인 FEHG 티켓 (${issues.length}건)>\n${lines.join('\n')}\n</JIRA>`;
};

const buildWeeklySlackBlock = (
  msgs: SlackUserMessage[],
  budget: number,
): string => {
  if (msgs.length === 0) return '';
  const buildOne = (m: SlackUserMessage) =>
    `[${m.date} | <#${m.channelId}> | ${m.permalink}]\n${m.text}\n\n---\n\n`;
  const byLen = [...msgs].sort((a, b) => b.text.length - a.text.length);
  const selected = new Set<string>();
  let used = 0;
  for (const m of byLen) {
    const block = buildOne(m);
    if (used + block.length > budget) continue;
    selected.add(m.ts);
    used += block.length;
  }
  if (selected.size === 0) return '';
  const sorted = [...msgs].sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
  const text = sorted
    .filter((m) => selected.has(m.ts))
    .map(buildOne)
    .join('');
  const truncNote =
    selected.size < msgs.length
      ? ` (전체 ${msgs.length}건 중 ${selected.size}건만 분석)`
      : '';
  return `<SLACK 본인 메시지 (활동 채널, ${selected.size}건${truncNote})>\n${text}</SLACK>`;
};

const splitWeeklyForSlackBlocks = (body: string): string[] => {
  const SECTION_LIMIT = 2900;
  const paragraphs = body.split(/\n\n+/);
  const chunks: string[] = [];
  let cur = '';
  for (const para of paragraphs) {
    const candidate = cur ? `${cur}\n\n${para}` : para;
    if (candidate.length <= SECTION_LIMIT) {
      cur = candidate;
      continue;
    }
    if (cur) chunks.push(cur);
    if (para.length <= SECTION_LIMIT) {
      cur = para;
    } else {
      for (let i = 0; i < para.length; i += SECTION_LIMIT) {
        chunks.push(para.slice(i, i + SECTION_LIMIT));
      }
      cur = '';
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
};

const handleWeeklyReportWork = async (p: WeeklyReportWorkerPayload) => {
  try {
    const doneRange = buildKstWeekRange(p.weekMonday);
    // 다음 주 = 한 일 주 + 7일
    const [y, m, d] = p.weekMonday.split('-').map((s) => parseInt(s, 10));
    const nextMonUtc = new Date(Date.UTC(y, m - 1, d + 7));
    const nextMonday = nextMonUtc.toISOString().slice(0, 10);
    const todoRange = buildKstWeekRange(nextMonday);

    const jiraAccountId = SLACK_JIRA_USER_MAP[p.triggerUserId];

    const userInfoPromise = client.users
      .info({ user: p.triggerUserId })
      .catch(() => null);
    const credsPromise = jiraAccountId
      ? getJiraCredsByAccountId(jiraAccountId).catch(() => null)
      : Promise.resolve(null);

    const dailyScrumPromise = fetchDailyScrumWeeklyReplies(
      client,
      DAILY_SCRUM_CHANNEL,
      p.triggerUserId,
      doneRange,
    );
    const slackPromise = fetchSlackMultiChannel(
      client,
      MONTHLY_REPORT_CHANNELS,
      p.triggerUserId,
      doneRange,
    );

    const igniteCreds = await credsPromise;
    const igniteAuth =
      igniteCreds?.igniteJiraEmail && igniteCreds?.igniteJiraApiToken
        ? {
            email: igniteCreds.igniteJiraEmail,
            token: igniteCreds.igniteJiraApiToken,
          }
        : null;

    const jiraPromise =
      jiraAccountId && igniteAuth
        ? fetchJiraNextWeekIssues(igniteAuth, jiraAccountId, todoRange)
        : Promise.resolve([] as NextWeekJiraIssue[]);

    const [userInfo, dailyReplies, slackResult, jiraIssues] = await Promise.all(
      [userInfoPromise, dailyScrumPromise, slackPromise, jiraPromise],
    );

    const userName =
      userInfo?.user?.profile?.display_name ||
      userInfo?.user?.real_name ||
      p.triggerUserId;

    console.log(
      `[worker] weekly-report 수집 완료: daily=${dailyReplies.length}, slack=${slackResult.messages.length}, jira=${jiraIssues.length}`,
    );

    const dailyBlock = buildWeeklyDailyScrumBlock(dailyReplies);
    const jiraBlock = buildWeeklyJiraBlock(jiraIssues);
    // SLACK 블록은 남은 char budget 내에서
    const headerSize = dailyBlock.length + jiraBlock.length || 0;
    const slackBudget = Math.max(0, WEEKLY_MAX_INPUT_CHARS - headerSize - 1000);
    const slackBlock = buildWeeklySlackBlock(slackResult.messages, slackBudget);

    const inputBlock = [dailyBlock, jiraBlock, slackBlock]
      .filter(Boolean)
      .join('\n\n');

    if (!inputBlock.trim()) {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `📅 *${userName}의 위클리 (${doneRange.monday} ~ ${doneRange.friday})* — 분석 가능한 데이터 없음`,
      });
      return;
    }

    const summary = await summarizeWeeklyReport(
      inputBlock,
      userName,
      { from: doneRange.monday, to: doneRange.friday },
      { from: todoRange.monday, to: todoRange.friday },
    );

    if (!summary) {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `❌ 위클리 LLM 요약 실패. 로그 확인 필요.`,
      });
      return;
    }

    const sections = [
      `# ✅ 한 일 (${doneRange.monday} ~ ${doneRange.friday})\n\n${summary.done || '_(데이터 없음)_'}`,
      `# 📋 할 일 (다음 주: ${todoRange.monday} ~ ${todoRange.friday})\n\n${summary.todo || '_(데이터 없음)_'}`,
      `# 💬 이슈/공유\n\n${summary.issues || '_(데이터 없음)_'}`,
    ];
    const finalBody = sections.join('\n\n---\n\n');

    const statsLine = `📝 수집: 데일리 ${dailyReplies.length}건 · 다음주 티켓 ${jiraIssues.length}건 · 슬랙 ${slackResult.messages.length}건${
      slackResult.failedChannels.length > 0
        ? ` · ⚠️ Slack ${slackResult.failedChannels.length}채널 미수집`
        : ''
    }${jiraAccountId && !igniteAuth ? ' · ⚠️ Atlassian 인증 없음 → Jira skip' : ''}${
      !jiraAccountId ? ' · ⚠️ accountId 매핑 없음 → Jira skip' : ''
    }`;

    const dmBlocks: any[] = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `📅 *${userName}의 위클리 (${doneRange.monday} ~ ${doneRange.friday})*`,
        },
      },
      { type: 'divider' },
      ...splitWeeklyForSlackBlocks(finalBody).map((text) => ({
        type: 'section' as const,
        text: { type: 'mrkdwn' as const, text },
      })),
      { type: 'divider' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: statsLine }] },
    ];

    await client.chat.postMessage({
      channel: p.triggerUserId,
      text: `${userName}의 위클리 (${doneRange.monday} ~ ${doneRange.friday})`,
      blocks: dmBlocks,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[worker] weekly-report 실패:', msg);
    try {
      await client.chat.postMessage({
        channel: p.triggerUserId,
        text: `❌ 위클리 분석 실패: ${msg}`,
      });
    } catch {
      /* ignore */
    }
  }
};

// ─── 티켓 모달 초기화 (LLM 요약 + 모달 update) ──────────────────────

const renderTicketModalError = async (
  viewId: string,
  callbackId: string,
  title: string,
) => {
  try {
    await client.views.update({
      view_id: viewId,
      view: {
        type: 'modal',
        callback_id: callbackId,
        title: { type: 'plain_text', text: title },
        close: { type: 'plain_text', text: '닫기' },
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: '❌ 쓰레드를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.',
            },
          },
        ],
      },
    });
  } catch (e) {
    console.error('[worker] 에러 모달 update 실패:', e);
  }
};

const handleInitTicketModalWork = async (p: InitTicketModalWorkerPayload) => {
  try {
    const [messages, epics, triggerName] = await Promise.all([
      fetchThreadMessages(client, p.channel, p.threadTs),
      getActiveEpics(),
      getSlackDisplayName(client, p.triggerUserId),
    ]);

    const draft = await summarizeThreadToTicket(messages, {
      assigneeName: triggerName,
    });

    await client.views.update({
      view_id: p.viewId,
      view: buildCreateTicketModalView({
        metadata: {
          channel: p.channel,
          threadTs: p.threadTs,
          triggerUserId: p.triggerUserId,
        },
        epics,
        draft,
        assigneeUserId: p.triggerUserId,
        instructions: '',
      }),
    });
  } catch (e) {
    console.error('[worker] init-ticket-modal 실패:', e);
    await renderTicketModalError(
      p.viewId,
      'create_ticket_modal_error',
      '티켓 만들기',
    );
  }
};

const handleInitBatchTicketModalWork = async (
  p: InitBatchTicketModalWorkerPayload,
) => {
  try {
    const defaultUsers = getDefaultTeamSlackIds();
    const [messages, epics] = await Promise.all([
      fetchThreadMessages(client, p.channel, p.threadTs),
      getActiveEpics(),
    ]);

    const draft = await summarizeThreadForBatchTicket(messages, {
      assigneeCount: defaultUsers.length,
    });

    await client.views.update({
      view_id: p.viewId,
      view: buildBatchTicketModalView({
        metadata: {
          channel: p.channel,
          threadTs: p.threadTs,
          triggerUserId: p.triggerUserId,
        },
        epics,
        draft,
        selectedUsers: defaultUsers,
        instructions: '',
      }),
    });
  } catch (e) {
    console.error('[worker] init-batch-ticket-modal 실패:', e);
    await renderTicketModalError(
      p.viewId,
      'create_batch_tickets_modal_error',
      '배치 티켓 만들기',
    );
  }
};

// ─── Dispatch (파일 끝에 위치: 위쪽 const handler 함수들의 TDZ 회피) ──

// satisfies 가 새 worker payload type 추가 시 컴파일 에러로 누락을 잡아준다.
const WORKER_HANDLERS = {
  create_ticket_work: handleCreateTicketWork,
  batch_ticket_work: handleBatchTicketWork,
  regenerate_summary_work: handleRegenerateSummary,
  batch_ticket_bulk_update_work: handleBatchTicketBulkUpdateWork,
  create_deploy_room_work: handleCreateDeployRoom,
  ext_create_ticket_work: handleExtCreateTicketWork,
  ext_batch_ticket_work: handleExtBatchTicketWork,
  monthly_report_work: handleMonthlyReportWork,
  weekly_report_work: handleWeeklyReportWork,
  with_teammates_work: handleWithTeammatesWork,
  init_ticket_modal_work: handleInitTicketModalWork,
  init_batch_ticket_modal_work: handleInitBatchTicketModalWork,
} satisfies WorkerHandlers;

export const WORKER_TYPES: ReadonlySet<WorkerPayload['type']> = new Set(
  Object.keys(WORKER_HANDLERS) as WorkerPayload['type'][],
);

export const handleWorker = async (payload: WorkerPayload): Promise<void> => {
  const handler = WORKER_HANDLERS[payload.type] as (
    p: WorkerPayload,
  ) => Promise<void>;
  if (!handler) {
    console.error(
      '[worker] 알 수 없는 payload type:',
      (payload as { type: string }).type,
    );
    return;
  }
  await handler(payload);
};
