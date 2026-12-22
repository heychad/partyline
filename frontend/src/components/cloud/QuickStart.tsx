import { Mic, Monitor, ChevronRight } from 'lucide-react';
export default function QuickStart({ recent, open, title, participants, microphone, devices, selectMicrophone, connections }: {
  recent: {id:string; title:string; created_at:string}[]; open: (id:string) => void;
  title: string; participants: string[]; microphone: string; devices: {name:string}[];
  selectMicrophone: (value:string) => void; connections: () => void;
}) {
  return <section className="cl-quick-start">
    <h1>{title || 'Ready to record'}</h1>
    {participants.length > 0 && <p className="cl-muted">{participants.join(', ')}</p>}
    <div className="cl-quick-inputs"><Mic size={15}/><select aria-label="Microphone" value={microphone} onChange={e=>selectMicrophone(e.target.value)}><option value="">System default</option>{devices.map(d=><option key={d.name} value={d.name}>{d.name}</option>)}</select><span><Monitor size={15}/>Mac audio</span></div>
    <button className="cl-text-button" onClick={connections}>Connections & audio check</button>
    {recent.length > 0 && <nav className="cl-recent" aria-label="Recent meetings">
      <h2>Recent meetings</h2>
      {recent.map(item=><button type="button" key={item.id} onClick={()=>open(item.id)}>
        <strong>{item.title}</strong><time dateTime={item.created_at}>{new Date(item.created_at).toLocaleDateString(undefined,{month:'short',day:'numeric'})}</time><ChevronRight size={15}/>
      </button>)}
    </nav>}
  </section>;
}
