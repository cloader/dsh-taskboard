// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TeamPanel } from '../src/client/board/TeamPanel.tsx'
import { disposeI18n, setLocalePreference } from '../src/client/i18n/runtime.ts'
import type { TeamCard, TeamLocalState } from '../src/shared/team.ts'
import { waitFor } from './wait-for.ts'

const stops: Array<()=>void>=[]
afterEach(()=>{
 while(stops.length) stops.pop()!()
 vi.restoreAllMocks();disposeI18n();localStorage.clear();document.body.replaceChildren()
})
it('renders live DoD, Agent comments and wait reason, then prefers final report evidence',async()=>{
 setLocalePreference('en')
 const card:TeamCard={
   id:'x',title:'Synthetic live card',description:'',prompt:'',project:'app',lane:'member',assignee:'member',
   status:'in_progress',dispatch:'running',version:2,attempt:'grant',previousResults:[],checklist:['one','two'],
   comments:[{id:'agent-comment',author:'member',source:'agent',attempt:'grant',text:'Agent explicit progress',at:1}],
   progress:{blocked:true,waitingForHuman:true,waitingReason:'Need review decision',localVersion:4,
     checklist:[{text:'one',checked:true,note:'Live note'},{text:'two',checked:false}]},
   createdAt:1,updatedAt:1
 }
 const state:TeamLocalState={mode:'server',connected:true,port:18680,state:{serverId:'s',members:[{id:'member',name:'A',revoked:false}],cards:[card]},mappings:{},workspaces:[],jobs:[]}
 vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({ok:true,value:state}))
 const host=document.createElement('div');document.body.append(host)
 const root=createRoot(host);stops.push(()=>root.unmount())
 root.render(<TeamPanel onClose={()=>{}}/>)
 await waitFor(()=>!!host.querySelector('.dsh-atb-team-card'))
 ;(host.querySelector('.dsh-atb-team-card') as HTMLButtonElement).click()
 await waitFor(()=>expect(host.textContent).toContain('Live note'))
 expect(host.textContent).toContain('Live checklist (final report is authoritative)')
 expect(host.textContent).toContain('✓ one');expect(host.textContent).toContain('○ two')
 expect(host.textContent).toContain('Evidence: Live note')
 expect(host.textContent).toContain('Waiting for human: Need review decision')
 expect(host.textContent).toContain('A · Agent progress: Agent explicit progress')
 // Poll same card into review; final report carries different evidence.
 card.status='in_review';card.dispatch='settled';card.version++
 card.result={executionId:'e',outcome:'succeeded',checklist:[{text:'one',checked:false},{text:'two',checked:true,note:'Final note'}]}
 delete card.progress
 await waitFor(()=>expect(host.textContent).toContain('Final note'),5000)
 expect(host.textContent).not.toContain('Live note')
 expect(host.textContent).toContain('○ one');expect(host.textContent).toContain('✓ two')
 expect(host.textContent).not.toContain('Need review decision')
})
