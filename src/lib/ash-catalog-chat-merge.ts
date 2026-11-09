import type {CatalogChat} from './ash-catalog-types';

const moment=(value:string|undefined)=>value?Date.parse(value):Number.NEGATIVE_INFINITY;
const sameKeys=(a:string[],b:string[])=>a.length===b.length&&a.every(key=>b.includes(key));
export const meaningfulCatalogTitle=(value:string)=>!!value.trim()&&!/^(?:Untitled(?: local)? chat|Saved chat \(long source title\))$/i.test(value.trim());

/** A partial observation supplies evidence; omitted fields are not removals or owner decisions. */
export function mergeCatalogChat(previous:CatalogChat,incoming:CatalogChat,previousSeenAt:string):CatalogChat {
  if(previous.key!==incoming.key||previous.id!==incoming.id||previous.source!==incoming.source||previous.hostId!==incoming.hostId)
    throw new Error('Catalog chat identity changed.');
  const result:CatalogChat={...previous,evidence:{...previous.evidence}};
  const evidence=result.evidence!;
  const later=(field:'title'|'summary'|'pinned'|'cwd')=>!!incoming.evidence?.[field]
    &&moment(incoming.evidence[field])>moment(previous.evidence?.[field]??previousSeenAt);
  const copyEvidence=(field:'title'|'summary'|'pinned'|'cwd')=>{
    if(incoming.evidence?.[field])evidence[field]=incoming.evidence[field];else delete evidence[field];
  };
  for(const field of ['title','summary'] as const){
    const useful=field==='title'?meaningfulCatalogTitle:((value:string)=>!!value.trim());
    if(useful(incoming[field])&&(!useful(previous[field])||later(field))){result[field]=incoming[field];copyEvidence(field);}
    // Equal values can establish provenance for legacy rows without changing their content.
    else if(incoming[field]===previous[field]&&incoming.evidence?.[field]
      &&moment(incoming.evidence[field])>=moment(previous.evidence?.[field]??previousSeenAt))evidence[field]=incoming.evidence[field];
  }
  if(later('pinned')||incoming.pinned===previous.pinned&&incoming.evidence?.pinned
    &&moment(incoming.evidence.pinned)>=moment(previous.evidence?.pinned??previousSeenAt)){
    result.pinned=incoming.pinned;copyEvidence('pinned');
  }else if(incoming.pinned&&!previous.pinned&&incoming.evidence?.pinned
    &&moment(incoming.evidence.pinned)===moment(previous.evidence?.pinned)){
    // Recent and pinned lists from one snapshot may overlap; its explicit pinned row wins.
    result.pinned=true;copyEvidence('pinned');
  }
  const oldProject=previous.evidence?.project,nextProject=incoming.evidence?.project;
  const incomingUnresolved=incoming.evidence?.unresolvedProject??(!incoming.projectSourceKeys.length&&nextProject?.kind==='explicit'?nextProject.observedAt:undefined);
  if(incomingUnresolved&&moment(incomingUnresolved)>moment(evidence.unresolvedProject)
    &&moment(incomingUnresolved)>=moment(oldProject?.observedAt??previousSeenAt))evidence.unresolvedProject=incomingUnresolved;
  const projectBaseline=Math.max(moment(oldProject?.observedAt??previousSeenAt),moment(evidence.unresolvedProject));
  const newerProject=!!nextProject&&moment(nextProject.observedAt)>projectBaseline;
  if(incoming.projectSourceKeys.length){
    const canMove=newerProject&&nextProject?.kind==='explicit';
    const canFill=!previous.projectSourceKeys.length&&(oldProject?.kind!=='explicit'&&!evidence.unresolvedProject||nextProject?.kind==='explicit'&&newerProject);
    if(canFill||canMove){
      result.projectSourceKeys=[...incoming.projectSourceKeys];
      if(nextProject)evidence.project={...nextProject};else delete evidence.project;
      if(nextProject?.kind==='explicit')delete evidence.unresolvedProject;
    }else if(sameKeys(previous.projectSourceKeys,incoming.projectSourceKeys)&&nextProject
      &&(!oldProject&&moment(nextProject.observedAt)>=moment(previousSeenAt)||nextProject.kind===oldProject?.kind&&moment(nextProject.observedAt)>moment(oldProject.observedAt)
        ||nextProject.kind==='explicit'&&oldProject?.kind==='directory'&&moment(nextProject.observedAt)>=moment(oldProject.observedAt))){
      evidence.project={...nextProject};
      if(nextProject.kind==='explicit'&&moment(nextProject.observedAt)>moment(evidence.unresolvedProject))delete evidence.unresolvedProject;
    }
  }else if(!previous.projectSourceKeys.length&&nextProject?.kind==='explicit'
    &&(!oldProject||moment(nextProject.observedAt)>moment(oldProject.observedAt))){
    // An unresolved explicit project prevents a directory guess within the same discovery.
    evidence.project={...nextProject};
  }
  // Activity dates never authorize reassignment. Missing ancillary values remain unknown.
  if(moment(incoming.updatedAt??undefined)>moment(previous.updatedAt??undefined))result.updatedAt=incoming.updatedAt;
  if(incoming.cwd&&(!result.cwd||later('cwd'))){result.cwd=incoming.cwd;copyEvidence('cwd');}
  else if(incoming.cwd===previous.cwd&&incoming.evidence?.cwd&&moment(incoming.evidence.cwd)>=moment(previous.evidence?.cwd??previousSeenAt))evidence.cwd=incoming.evidence.cwd;
  if(!result.url&&incoming.url)result.url=incoming.url;
  result.available=previous.available||incoming.available;
  if(!Object.keys(evidence).length)delete result.evidence;
  return result;
}
