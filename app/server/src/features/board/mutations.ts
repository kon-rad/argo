import { assignTask, createTask, trackerRef, type Agent, type CreateTaskOpts } from '../../org.js';

export interface BoardAssignmentInput {
  area?: string;
  project?: string;
  feature?: string;
  work?: string;
  needs?: string;
  repo?: string;
  ship_now?: boolean;
}

export type BoardCreateInput = BoardAssignmentInput &
  Pick<CreateTaskOpts, 'title' | 'body' | 'contract' | 'board' | 'priority' | 'kind' | 'deps'> &
  { assignee?: string | null };

async function assignmentFields(input: BoardAssignmentInput, warn?: (line: string) => void) {
  return {
    ...(await trackerRef(input, warn)),
    type: input.work,
    needs: input.needs,
    repo: input.repo,
    shipNow: input.ship_now,
  };
}

export async function createBoardTask(caller: Agent, input: BoardCreateInput, run?: string, warn?: (line: string) => void) {
  return createTask(caller, {
    ...(await assignmentFields(input, warn)),
    assignee: input.assignee ?? null,
    title: input.title,
    body: input.body,
    contract: input.contract,
    board: input.board,
    priority: input.priority,
    kind: input.kind,
    deps: input.deps,
    run,
  });
}

export async function assignBoardTask(caller: Agent, taskId: string, assignee: string, input: BoardAssignmentInput, run?: string, warn?: (line: string) => void) {
  return assignTask(caller, { ...(await assignmentFields(input, warn)), taskId, assignee, run });
}
