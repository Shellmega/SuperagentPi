import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { G02MockBackend } from '../lab/backend'
import { App } from './App'
import './styles.css'

const container = document.getElementById('root')
if (!container) throw new Error('missing #root')

const backend = new G02MockBackend()

createRoot(container).render(
  <StrictMode>
    <App backend={backend} />
  </StrictMode>,
)
