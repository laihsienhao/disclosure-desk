import '@atlaskit/css-reset';
import './desk.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { view } from '@forge/bridge';
import { App } from './App';

// Dark mode and design tokens follow the user's Confluence theme. If theming cannot be enabled
// (e.g. outside Confluence), the token fallbacks keep the light theme.
view.theme.enable().catch((e: unknown) => console.warn('Disclosure Desk: theming could not be enabled; using the light theme.', e));

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
