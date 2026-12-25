import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';
import { Toasts } from './ui.tsx';

// Each screen is its own bundle, so the hall display never downloads the admin pages.
const pages = {
  '/': ['نظام الدور', lazy(() => import('./pages/Home.tsx'))],
  '/owner': ['الإدارة الرئيسية', lazy(() => import('./pages/Owner.tsx'))],
  '/admin': ['لوحة مدير الشركة', lazy(() => import('./pages/Admin.tsx'))],
  '/staff': ['شاشة الموظف', lazy(() => import('./pages/Staff.tsx'))],
  '/kiosk': ['طلب الخدمة', lazy(() => import('./pages/Kiosk.tsx'))],
  '/display': ['شاشة الأرقام', lazy(() => import('./pages/Display.tsx'))],
} as const;
const [title, Page] = pages[location.pathname as keyof typeof pages] ?? pages['/'];
document.title = title;

createRoot(document.getElementById('app')!).render(
  <StrictMode><Suspense><Page /></Suspense><Toasts /></StrictMode>,
);
