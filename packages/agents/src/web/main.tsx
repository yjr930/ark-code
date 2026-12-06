import * as React from 'react';
import { createRoot } from 'react-dom/client';
import '../ui/style/agents.css';
import './web.css';
import { WebRoot } from './app';

const container = document.getElementById('root');
if (!container) {
    throw new Error('Missing #root container.');
}
createRoot(container).render(<WebRoot />);
