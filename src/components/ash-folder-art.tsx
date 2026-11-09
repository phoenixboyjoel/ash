import { homeProjectColor } from '@/lib/ash-home-view';

export default function FolderArt({ id }: { id: string }) {
  const [front, back] = homeProjectColor(id);
  return <svg className="home-folder-art" viewBox="0 0 60 48" aria-hidden="true"><path d="M3 10a5 5 0 0 1 5-5h14l6 6h24a5 5 0 0 1 5 5v24a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5V10Z" fill={front} /><path d="M3 18a5 5 0 0 1 5-5h44a5 5 0 0 1 5 5v22a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5V18Z" fill={back} /><path d="M8 13h44" stroke="white" strokeOpacity=".5" /><path d="M10 36h13" stroke={front} strokeWidth="2" strokeLinecap="round" opacity=".65" /></svg>;
}
