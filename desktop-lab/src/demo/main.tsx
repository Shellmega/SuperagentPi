import { createRoot } from 'react-dom/client'
import '../renderer/styles.css'
import { Workbench } from './Workbench'
createRoot(document.getElementById('root')!).render(<Workbench />)
