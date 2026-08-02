// 共享 WebSocket 客户端：自动重连、队列化发送、状态分发
export function connectWs({ role, onState, onStatus }) {
  let ws = null;
  let closed = false;
  let retry = 0;
  let queue = [];

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/ws`;

  function open() {
    ws = new WebSocket(url);
    ws.onopen = () => {
      retry = 0;
      ws.send(JSON.stringify({ type: "hello", role }));
      for (const m of queue) ws.send(JSON.stringify(m));
      queue = [];
      onStatus && onStatus("connected");
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "state") onState(msg.reason, msg.state);
    };
    ws.onclose = () => {
      if (closed) return;
      onStatus && onStatus("reconnecting");
      const wait = Math.min(1000 * 2 ** retry++, 8000);
      setTimeout(open, wait);
    };
    ws.onerror = () => ws.close();
  }

  open();

  return {
    send(m) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
      else queue.push(m);
    },
    close() {
      closed = true;
      ws.close();
    },
  };
}
