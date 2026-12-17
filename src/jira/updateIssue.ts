import { adfToMarkdown, markdownToAdf } from './adf';
import { jiraClient } from './client';

export interface UpdateTaskInput {
  issueKey: string;
  summary?: string;
  description?: string;
  startDate?: string;
  dueDate?: string;
  originalEstimate?: string;
}

export interface JiraIssueDetails {
  key: string;
  summary: string;
  description: string;
  startDate: string | null;
  dueDate: string | null;
  originalEstimate: string | null;
}

/**
 * Jira 이슈 상세 조회 (제목, 본문, 시작일, 종료일, 추정치)
 */
export const getIssueDetails = async (
  issueKey: string
): Promise<JiraIssueDetails | null> => {
  try {
    const res = await jiraClient.get(`/issue/${issueKey}`, {
      params: {
        fields: 'summary,description,customfield_10015,duedate,timetracking',
      },
    });
    const fields = res.data.fields;
    return {
      key: res.data.key,
      summary: fields.summary || '',
      description: adfToMarkdown(fields.description),
      startDate: fields.customfield_10015 || null,
      dueDate: fields.duedate || null,
      originalEstimate: fields.timetracking?.originalEstimate || null,
    };
  } catch (e: any) {
    console.error(
      '[jira] getIssueDetails 실패:',
      JSON.stringify(e?.response?.data || { message: e?.message }, null, 2)
    );
    return null;
  }
};

/**
 * Jira 이슈 필드 업데이트. 전달된 필드만 변경한다.
 */
export const updateIssue = async (input: UpdateTaskInput): Promise<boolean> => {
  const fields: Record<string, unknown> = {};

  if (input.summary !== undefined) fields.summary = input.summary;
  if (input.description !== undefined) fields.description = markdownToAdf(input.description);
  if (input.startDate !== undefined)
    fields.customfield_10015 = input.startDate || null;
  if (input.dueDate !== undefined) fields.duedate = input.dueDate || null;
  if (input.originalEstimate !== undefined) {
    fields.timetracking = {
      originalEstimate: input.originalEstimate || null,
    };
  }

  if (Object.keys(fields).length === 0) return true;

  try {
    await jiraClient.put(`/issue/${input.issueKey}`, { fields });
    return true;
  } catch (e: any) {
    console.error(
      `[jira] updateIssue ${input.issueKey} 실패:`,
      JSON.stringify(e?.response?.data || { message: e?.message }, null, 2)
    );
    return false;
  }
};
