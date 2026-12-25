import { useEffect } from 'react';
import type { Role } from '../../shared/types.ts';
import { useLoad } from '../api.ts';
import { Denied, goHome } from '../ui.tsx';

export default function Home() {
  const { data, error, reload } = useLoad<{ role: Role }>('/api/session');
  useEffect(() => { if (data) goHome(data.role); }, [data]);
  return error ? <Denied error={error} reload={reload} /> : null;
}
