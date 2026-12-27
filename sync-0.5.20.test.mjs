import './nonet.mjs'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserCandidates, browserName, windowsBrowserPath, openBrowser, lockProfile } from './browser-runtime.mjs'
import { wrapFetch } from './opencode2.mjs'

test('Thorium is discovered by its default path, install path and name', () => {
  const thorium = 'D:\\Portable\\Thorium\\thorium.exe'
  expect(windowsBrowserPath('"' + thorium + '" --single-argument %1')).toBe(thorium)
  expect(browserCandidates({ platform:'win32', env:{}, exists:p=>p===thorium, defaultBrowser:thorium })).toContain(thorium)
  for (const name of [thorium,'/usr/bin/thorium-browser','/Applications/Thorium.app/Contents/MacOS/Thorium']) {
    expect(browserName(name)).toBe('Thorium')
  }
})

test('OpenCode 2 forwards Request method, new body and original/override signal', async () => {
  const received=[]
  const send=wrapFetch(async (url, init)=>{received.push(init);return new Response('ok')}, '', async()=>({}))
  const controller=new AbortController()
  const request=new Request('http://127.0.0.1/test',{method:'POST',body:'old',signal:controller.signal})
  await send(request,{body:'new'})
  expect(received[0].method).toBe('POST')
  expect(received[0].body).toBe('new')
  expect(received[0].signal).toBe(request.signal)
  controller.abort()
  expect(received[0].signal.aborted).toBe(true)
  const other=new AbortController()
  await send(request,{method:'PUT',body:'override',signal:other.signal})
  expect(received[1].method).toBe('PUT')
  expect(received[1].signal).toBe(other.signal)
})

test.skipIf(process.platform==='win32'||process.getuid?.()===0)('busy DevToolsActivePort waits until timeout, not launch failure',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mclaw-port-'))
  const browser=join(dir,'chromium'), profile=join(dir,'profile')
  writeFileSync(browser,'')
  try {
    const spawnProcess=()=>{
      const child=Object.assign(new EventEmitter(),{pid:0,exitCode:null,signalCode:null,stdio:[],kill:()=>true})
      writeFileSync(join(profile,'DevToolsActivePort'),'9222\n/devtools/browser/x\n',{mode:0o000})
      queueMicrotask(()=>child.emit('spawn'))
      return child
    }
    await expect(openBrowser({browser,profile,transport:'port',timeout:400,spawnProcess,lockRoot:join(dir,'locks')})).rejects.toMatchObject({code:'cdp_timeout'})
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test.skipIf(process.platform==='win32')('macOS EPERM when browser already exiting does not retain lock',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mclaw-exit-'))
  const browser=join(dir,'chromium'),profile=join(dir,'profile'),lockRoot=join(dir,'locks')
  writeFileSync(browser,'')
  const pid=2**30
  const stream=()=>Object.assign(new EventEmitter(),{write(){},destroy(){},setEncoding(){}})
  const input=stream(),output=stream()
  input.write=text=>output.emit('data',JSON.stringify({id:JSON.parse(text.slice(0,-1)).id,result:{}})+'\0')
  const child=Object.assign(new EventEmitter(),{pid,exitCode:null,signalCode:null,stdio:[null,null,stream(),input,output]})
  const spawnProcess=()=>{queueMicrotask(()=>child.emit('spawn'));return child}
  const kill=process.kill,signals=[]
  try{
    process.kill=(to,signal)=>{
      if(to!==-pid)return kill.call(process,to,signal)
      signals.push(signal)
      setTimeout(()=>{child.exitCode=0;child.emit('exit',0)},20)
      throw Object.assign(new Error('EPERM'),{code:'EPERM'})
    }
    const handle=await openBrowser({browser,profile,transport:'pipe',spawnProcess,lockRoot})
    output.emit('end')
    expect(await handle.close()).toEqual({forced:false})
    expect(signals).toEqual(['SIGTERM'])
    await (await lockProfile(profile,{root:lockRoot}))()
  }finally{process.kill=kill;rmSync(dir,{recursive:true,force:true})}
})
