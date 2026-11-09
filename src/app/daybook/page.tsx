import type { Metadata } from 'next';
import DaybookWorkspace from '@/components/daybook-workspace';

export const metadata: Metadata = { title: 'ASH · Home', description: 'Your projects, conversations and next steps, with Ash close by.' };

export default function DaybookPage() { return <DaybookWorkspace />; }
