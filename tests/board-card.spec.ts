// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { projectBoardCard, boardHumanWaiting } from '../src/shared/board-card.ts'
import { isArchivedAccepted, markArchivedAccepted, type TaskRecord } from '../src/shared/protocol.ts'
import { dependencyState } from '../src/shared/dependencies.ts'
import { BoardController } from '../src/client/controller.ts'
import { isStaleClaim } from '../src/client/board/format.ts'
import { waitFor } from './wait-for.ts'

function record(id: string): TaskRecord {
  return { id, title: id, description: '等待用户提供 API key', prompt: 'full prompt', workspaceId:'ws-a', status:'in_progress', urgency:'normal', blocked:false, execution:{mode:'claim'}, version:1, createdAt:1, updatedAt:1, createdBy:{kind:'user'}, updatedBy:{kind:'user'}, checklist:[{id:'c',text:'full check',checked:true}], comments:[{id:'c1',threadId:'user',version:1,createdAt:1,body:'full comment'}], executions:[{id:'old',trigger:'manual',outcome:'succeeded',sessionId:'old-session',report:{summary:'full report',changedFiles:['src/example.ts'],checks:['check detail'],artifacts:['artifact'],risk:'risk'}},{id:'running',trigger:'manual',outcome:'running',sessionId:'live-session',lastActivityAt:1}] }
}

it('projects derived display information without histories or edit fields', () => {
  const full=record('a'); const card=projectBoardCard(full)
  expect(card).toMatchObject({ card:true, running:true, sessionId:'live-session', lastOutcome:'running', commentCount:1, checklist:{done:1,total:1} })
  expect(boardHumanWaiting(card)).toEqual(boardHumanWaiting(full))
  expect(isStaleClaim(card,2_000_000)).toBe(isStaleClaim(full,2_000_000))
  for(const key of ['description','prompt','comments','executions','createdBy','updatedBy']) expect(card).not.toHaveProperty(key)
  const prior=record('prior'); prior.status='archived'; markArchivedAccepted(prior,100)
  full.blockedBy=['prior']
  expect(isArchivedAccepted(projectBoardCard(prior))).toBe(true)
  expect(dependencyState([projectBoardCard(prior)],projectBoardCard(full))).toEqual(dependencyState([prior],full))
  expect(full.executions).toHaveLength(2)
})

it('only fetches details on selection and ignores a late reply after switching/closing', async () => {
  localStorage.clear()
  const a=record('a'), b=record('b')
  const tasks=[a,b]
  const pending: Array<{ id:string; resolve:(task:TaskRecord)=>void }>=[]
  const get=vi.fn((id:string)=>new Promise<TaskRecord>(resolve=>pending.push({id,resolve})))
  const state=vi.fn(async()=>({schemaVersion:1,revision:1,tasks}))
  const boardState=vi.fn(async()=>({schemaVersion:1,revision:1,tasks:tasks.map(projectBoardCard)}))
  const controller=new BoardController({get,state,boardState,workspaces:async()=>[{id:'ws-a',path:'/a',title:'A',sessionCount:0}]} as never)
  try {
    await controller.refresh()
    expect(get).not.toHaveBeenCalled()
    expect(state).not.toHaveBeenCalled()
    controller.select('a'); controller.select('b')
    pending[1]!.resolve(structuredClone(b))
    await waitFor(()=>controller.getSnapshot().selectedTask?.id==='b')
    pending[0]!.resolve(structuredClone(a)); await Promise.resolve()
    expect(controller.getSnapshot().selectedTask?.id).toBe('b')
    // An SSE/explicit refresh re-fetches only the currently open task.
    b.version=2; b.description='changed detail'
    await controller.refresh()
    expect(get).toHaveBeenLastCalledWith('b')
    expect(controller.getSnapshot().selectedTask?.description).not.toBe('changed detail')
    pending[2]!.resolve(structuredClone(b))
    await waitFor(()=>controller.getSnapshot().selectedTask?.description==='changed detail')
    controller.select('a'); controller.select(undefined)
    pending[3]!.resolve(structuredClone(a)); await Promise.resolve()
    expect(controller.getSnapshot().selectedTask).toBeUndefined()
    // Edit opens only with a full record, never using the card as a create form.
    controller.openEditor('a'); await Promise.resolve()
    expect(controller.getSnapshot().editingTask).toBeUndefined()
    pending[4]!.resolve(structuredClone(a))
    await waitFor(()=>controller.getSnapshot().editingTask?.id==='a')
    expect(controller.getSnapshot().editingTask?.description).toBe(a.description)
  } finally {controller.dispose();localStorage.clear()}
})

it('retains the board on a failed detail request and retries the selected task', async () => {
  localStorage.clear()
  const a = record('a')
  const get = vi.fn(async () => a).mockRejectedValueOnce(new Error('detail timeout'))
  const boardState = async () => ({ schemaVersion: 1, revision: 1, tasks: [projectBoardCard(a)] })
  const controller = new BoardController({ get, boardState, workspaces: async () => [{ id: 'ws-a', path: '/a', title: 'A', sessionCount: 0 }] } as never)
  try {
    await controller.refresh()
    controller.select('a')
    await waitFor(() => controller.getSnapshot().detailError === 'detail timeout')
    expect(controller.getSnapshot().ledger.tasks).toHaveLength(1)
    expect(controller.getSnapshot().selectedTask).toBeUndefined()
    controller.select('a')
    await waitFor(() => controller.getSnapshot().selectedTask?.id === 'a')
    expect(controller.getSnapshot().detailError).toBeUndefined()
  } finally { controller.dispose(); localStorage.clear() }
})
