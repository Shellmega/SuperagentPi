// Test-only entry: normal renderer/main.tsx never exposes these controls.
import { createRoot } from 'react-dom/client'
import { App } from '../src/renderer/App'
import { G02MockBackend } from '../src/lab/backend'
import '../src/renderer/styles.css'
const backend = new G02MockBackend()
let hold = false
let release: (() => void) | null = null
const submit = backend.submitTargetInput.bind(backend)
backend.submitTargetInput = async request => {
  if (hold) { hold = false; await new Promise<void>(resolve => { release = resolve }) }
  return submit(request)
}
Object.assign(window, { __fixHooks: {
  backend,
  holdNext: () => { hold = true },
  release: () => { release?.(); release = null },
  pending: () => release !== null,
} })
createRoot(document.getElementById('root')!).render(<App backend={backend} />)
