use super::Shared;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{future::Future, sync::Arc, time::Duration};
use tokio::{net::TcpStream, sync::mpsc, time::timeout};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
use super::archive::{echo::Echo, Frame, Live};

/// Live audio for one channel. The microphone is cleaned of speaker echo, which
/// needs the Mac audio from the same moment.
pub struct Source {
    frames: mpsc::Receiver<Frame>,
    echo: Option<(Echo, mpsc::Receiver<Frame>)>,
    waiting: Option<Frame>,
}
impl Source {
    pub fn mac_audio(frames: mpsc::Receiver<Frame>) -> Self {
        Self { frames, echo: None, waiting: None }
    }
    pub fn microphone(frames: mpsc::Receiver<Frame>, mac_audio: mpsc::Receiver<Frame>) -> Self {
        Self { frames, echo: Some((Echo::new(), mac_audio)), waiting: None }
    }
    /// `select!` can drop this at any await, so an unfinished frame stays in `waiting`.
    async fn next(&mut self) -> Option<Frame> {
        if self.waiting.is_none() {
            self.waiting = self.frames.recv().await;
        }
        if let (Some((echo, mac_audio)), Some(frame)) = (&mut self.echo, &self.waiting) {
            while !echo.ready(frame) {
                echo.hear(mac_audio.recv().await);
            }
            return self.waiting.take().map(|frame| echo.clean(frame));
        }
        self.waiting.take()
    }
}
pub async fn open(key: &str, remote: bool, participants: &[String]) -> Result<Socket, String> {
    open_at(
        "wss://streaming.assemblyai.com/v3/ws",
        key,
        remote,
        participants,
    )
    .await
}
async fn open_at(
    endpoint: &str,
    key: &str,
    remote: bool,
    participants: &[String],
) -> Result<Socket, String> {
    let mut url =
        url::Url::parse(endpoint).map_err(|_| "Invalid transcription endpoint.".to_string())?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("sample_rate", "48000")
            .append_pair("encoding", "pcm_s16le")
            .append_pair("speech_model", "assemblyai-stt-3-7-realtime")
            .append_pair("language_codes", &json!([super::DEFAULT_TRANSCRIPTION_LANGUAGE]).to_string())
            .append_pair("mode", "balanced");
        if remote {
            q.append_pair("speaker_labels", "true");
        }
        if !participants.is_empty() {
            q.append_pair(
                "keyterms_prompt",
                &serde_json::to_string(participants).unwrap(),
            );
        }
    }
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| "Could not prepare the transcription connection.".to_string())?;
    request.headers_mut().insert(
        "Authorization",
        key.parse()
            .map_err(|_| "The AssemblyAI key contains invalid characters.".to_string())?,
    );
    let (mut socket, _) = timeout(Duration::from_secs(15), connect_async(request))
        .await
        .map_err(|_| "AssemblyAI connection timed out.".to_string())?
        .map_err(|e| match e {
            tokio_tungstenite::tungstenite::Error::Http(r) => format!(
                "AssemblyAI rejected the connection (HTTP {}). Check your API key and credits.",
                r.status().as_u16()
            ),
            _ => "Could not connect to AssemblyAI. Check your internet connection.".into(),
        })?;
    let ready=timeout(Duration::from_secs(15),async {
        while let Some(message)=socket.next().await {
            let message=message.map_err(|_|"AssemblyAI closed the connection before starting.".to_string())?;
            if let Message::Text(text)=message {
                let value:Value=serde_json::from_str(&text).map_err(|_|"AssemblyAI returned an invalid message.".to_string())?;
                if value["type"]=="Begin" {return Ok(());}
                if value["type"]=="Error" || value.get("error").is_some(){return Err("AssemblyAI could not start transcription. Check the model and account credits.".into());}
            }
        }
        Err("AssemblyAI closed the connection before starting.".into())
    }).await.unwrap_or_else(|_|Err("AssemblyAI did not start the session in time.".into()));
    if let Err(e) = ready {
        let _ = socket.close(None).await;
        return Err(e);
    }
    Ok(socket)
}
pub async fn terminate(mut socket: Socket) {
    let _ = timeout(
        Duration::from_secs(3),
        socket.send(Message::Text(
            json!({"type":"Terminate"}).to_string().into(),
        )),
    )
    .await;
    let _ = timeout(Duration::from_secs(3), socket.close(None)).await;
}
async fn consume(
    shared: &Shared,
    channel: &str,
    generation: u32,
    offset: f64,
    text: &str,
) -> Result<bool, String> {
    let event: Value =
        serde_json::from_str(text).map_err(|_| "Invalid transcription response.".to_string())?;
    if event["type"] == "Termination" {
        return Ok(true);
    }
    if event["type"] == "Error" || event.get("error").is_some() {
        return Err("AssemblyAI reported an error. Audio is still being saved locally.".into());
    }
    let persist = event["end_of_turn"] == true;
    let changed = shared
        .meeting
        .lock()
        .await
        .apply(channel, generation, offset, &event);
    if changed {
        shared.publish_soon(persist);
        if persist {
            shared.notes_wake.notify_one();
        }
    }
    Ok(false)
}
pub async fn run(
    shared: Arc<Shared>,
    channel: &'static str,
    key: String,
    mut source: Source,
) {
    let Some(mut socket) = reconnect(&shared, channel, &key, &source.frames).await else {
        return;
    };
    let mut connected_at = tokio::time::Instant::now();
    let mut generation = 0;
    let mut offset = 0.0;
    let mut first = true;
    let mut expected = 0.0;
    let mut pending: Option<Frame> = None;
    shared.connection(channel, "Connected").await;
    loop {
        let failed = tokio::select! {
            _=tokio::time::sleep_until(connected_at+Duration::from_secs(10_200))=>true,
            frame=async { if let Some(frame)=pending.take(){Some(frame)}else{source.next().await} }=>match frame {
                Some(frame)=>{
                    if first {offset=frame.start;expected=frame.start;first=false;}
                    let send=match frame.after(expected) {
                        Live::Send(frame)=>Some(frame),
                        Live::Fill{silence,next}=>{pending=Some(next);Some(silence)}
                        Live::Restart(frame)=>{pending=Some(frame);None}
                    };
                    match send {
                        Some(frame)=>{
                            expected=frame.end();
                            !matches!(timeout(Duration::from_secs(5),socket.send(Message::Binary(frame.pcm.into()))).await,Ok(Ok(_)))
                        }
                        None=>true,
                    }
                }
                None=>{
                    let drain=finish(&mut socket,|text| { let shared=shared.clone(); async move {consume(&shared,channel,generation,offset,&text).await} }).await;
                    if let Err(e)=drain{shared.warning(e).await;}
                    let _=timeout(Duration::from_secs(2),socket.close(None)).await; shared.connection(channel,"Stopped").await; return;
                }
            },
            message=socket.next()=>match message {
                Some(Ok(Message::Text(text)))=>consume(&shared,channel,generation,offset,&text).await.unwrap_or(true),
                Some(Ok(Message::Ping(data)))=>!matches!(timeout(Duration::from_secs(3),socket.send(Message::Pong(data))).await,Ok(Ok(_))),
                Some(Ok(Message::Close(_)))|Some(Err(_))|None=>true,
                _=>false,
            }
        };
        if !failed {
            continue;
        }
        let _ = timeout(Duration::from_secs(1), socket.close(None)).await;
        shared.warning(format!("{} transcription connection interrupted. Local audio continues; some live text may be missing.",if channel=="me"{"Microphone"}else{"Mac audio"})).await;
        shared.connection(channel, "Reconnecting").await;
        shared.meeting.lock().await.recovery_needed = true;
        match reconnect(&shared, channel, &key, &source.frames).await {
            Some(ws) => {
                socket = ws;
                generation += 1;
                first = true;
                connected_at = tokio::time::Instant::now();
                shared.connection(channel, "Connected").await;
            }
            None => {
                shared
                    .connection(channel, "Offline — audio saved locally")
                    .await;
                return;
            }
        }
    }
}

async fn reconnect(
    shared: &Shared,
    channel: &str,
    key: &str,
    receiver: &mpsc::Receiver<Frame>,
) -> Option<Socket> {
    let mut delay = 0;
    loop {
        if receiver.is_closed() || shared.stop.is_cancelled() {
            return None;
        }
        if delay > 0 {
            tokio::select! {_ = shared.stop.cancelled()=>return None,_=tokio::time::sleep(Duration::from_secs(delay))=>{}}
        }
        let participants = shared.meeting.lock().await.participants.clone();
        let result = tokio::select! {_ = shared.stop.cancelled()=>return None,r=open(key,channel=="remote",&participants)=>r};
        match result {
            Ok(ws) => return Some(ws),
            Err(_) => {
                shared.meeting.lock().await.recovery_needed = true;
                shared.warning("Live transcription is offline. Local recording continues; reconnecting automatically.".into()).await;
                shared
                    .connection(channel, "Reconnecting — recording locally")
                    .await;
                delay = if delay == 0 { 1 } else { (delay * 2).min(30) };
            }
        }
    }
}

async fn finish<F, Fut>(socket: &mut Socket, mut on_text: F) -> Result<(), String>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<bool, String>>,
{
    timeout(
        Duration::from_secs(3),
        socket.send(Message::Text(
            json!({"type":"Terminate"}).to_string().into(),
        )),
    )
    .await
    .map_err(|_| "Could not finish the transcription connection in time.".to_string())?
    .map_err(|_| {
        "The transcription connection closed before the final words arrived.".to_string()
    })?;
    timeout(Duration::from_secs(15),async {
        while let Some(message)=socket.next().await {
            match message {
                Ok(Message::Text(text))=>if on_text(text.to_string()).await?{return Ok(());},
                Ok(Message::Ping(data))=>{let _=socket.send(Message::Pong(data)).await;},
                Ok(Message::Close(_))|Err(_)=>break,_=>{}
            }
        }
        Err("The transcription connection ended before the final words arrived. Review the saved transcript.".into())
    }).await.map_err(|_|"The final words did not arrive in time. Review the saved transcript.".to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn websocket_auth_pcm_and_termination_drain() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}/v3/ws", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_hdr_async(
                tcp,
                |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                    assert_eq!(request.headers()["Authorization"], "test-only-key");
                    let query = request.uri().query().unwrap();
                    assert!(query.contains("speech_model=assemblyai-stt-3-7-realtime&"));
                    assert!(query.contains("speaker_labels=true"));
                    let language = url::form_urlencoded::parse(query.as_bytes())
                        .find(|(name, _)| name == "language_codes")
                        .map(|(_, value)| value.into_owned());
                    assert_eq!(language.as_deref(), Some(r#"["en"]"#));
                    assert!(!query.contains("max_speakers"));
                    assert!(!query.contains("test-only-key"));
                    Ok(response)
                },
            )
            .await
            .unwrap();
            ws.send(Message::Text(json!({"type":"Begin"}).to_string().into()))
                .await
                .unwrap();
            assert!(
                matches!(ws.next().await.unwrap().unwrap(),Message::Binary(data) if data.len()==9600)
            );
            let end = ws.next().await.unwrap().unwrap();
            assert!(matches!(end,Message::Text(t) if t.contains("Terminate")));
            for event in [
                json!({"type":"Turn","end_of_turn":true}),
                json!({"type":"Termination"}),
            ] {
                ws.send(Message::Text(event.to_string().into()))
                    .await
                    .unwrap();
            }
        });
        let mut ws = open_at(&endpoint, "test-only-key", true, &["Nicole".into()])
            .await
            .unwrap();
        ws.send(Message::Binary(vec![0; 9600].into()))
            .await
            .unwrap();
        let seen = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        finish(&mut ws, |text| {
            let seen = seen.clone();
            async move {
                let v: Value = serde_json::from_str(&text).unwrap();
                let kind = v["type"].as_str().unwrap().to_string();
                let done = kind == "Termination";
                seen.lock().await.push(kind);
                Ok(done)
            }
        })
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(
            *seen.lock().await,
            vec!["Turn", "Termination"]
        );
    }
}
