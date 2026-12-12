import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { startAppearance } from './app/appearance';
import './styles.css';

const stopAppearance = startAppearance();
if (import.meta.hot) import.meta.hot.dispose(stopAppearance);

// The app's shell says which device it runs on before the page loads; in a browser,
// `?idiom=phone` stands in for it.
const idiom = new URLSearchParams(location.search).get('idiom');
if (!document.documentElement.dataset.deviceIdiom && (idiom === 'phone' || idiom === 'pad')) {
  document.documentElement.dataset.deviceIdiom = idiom;
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
