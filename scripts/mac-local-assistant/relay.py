"""Private stdin/stdout relay. Inference stays on this Mac; tools execute on PC."""
import json
import sys
import urllib.request

MODEL = 'qwen3.5:9b'
MAX_BYTES = 2 * 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        raise ValueError('redirect_refused')


def request(endpoint, data=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    req = urllib.request.Request('http://127.0.0.1:11434/api/' + endpoint,
                                 data=None if data is None else json.dumps(data).encode(),
                                 headers={'Content-Type': 'application/json'})
    with opener.open(req, timeout=240) as response:
        raw = response.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError('response_limit')
        return json.loads(raw)


def local_model():
    tags = request('tags').get('models', [])
    matches = [m for m in tags if m.get('name') == MODEL or m.get('model') == MODEL]
    if len(matches) != 1:
        raise ValueError('local_model_unavailable')
    row = matches[0]
    if row.get('remote_host') or row.get('remote_model') or row.get('details', {}).get('format') not in ('gguf', 'safetensors'):
        raise ValueError('remote_model_refused')
    info = request('show', {'model': MODEL})
    if info.get('remote_host') or info.get('remote_model') or not {'completion', 'tools'}.issubset(info.get('capabilities', [])):
        raise ValueError('local_model_unavailable')
    return info.get('capabilities', [])


def serve(value):
    if not isinstance(value, dict) or value.get('version') != 1 or value.get('operation') not in ('status', 'chat'):
        raise ValueError('invalid_request')
    capabilities = local_model()
    result = {'version': 1, 'local': True, 'model': MODEL}
    if value['operation'] == 'status':
        return dict(result, available=True, capabilities=capabilities)
    if set(value) - {'version', 'operation', 'messages', 'tools', 'format'}:
        raise ValueError('invalid_request')
    messages = value.get('messages')
    if not isinstance(messages, list) or not 1 <= len(messages) <= 160:
        raise ValueError('invalid_messages')
    for message in messages:
        if not isinstance(message, dict) or message.get('role') not in ('system', 'user', 'assistant', 'tool'):
            raise ValueError('invalid_messages')
        if not isinstance(message.get('content', ''), str):
            raise ValueError('invalid_messages')
    tools = value.get('tools', [])
    if not isinstance(tools, list) or len(tools) > 20:
        raise ValueError('invalid_tools')
    body = {'model': MODEL, 'messages': messages, 'stream': False, 'think': False,
            'keep_alive': '15m', 'options': {'num_ctx': 32768, 'num_predict': 4096, 'temperature': 0.2}}
    if tools:
        body['tools'] = tools
    if value.get('format'):
        body['format'] = value['format']
    answer = request('chat', body)
    if answer.get('error') or answer.get('model') != MODEL or answer.get('done') is not True:
        raise ValueError('inference_unconfirmed')
    message = answer.get('message', {})
    # Do not return private reasoning or native provider payloads to the PC.
    public = {k: message[k] for k in ('role', 'content', 'tool_calls') if k in message}
    if public.get('role') != 'assistant' or not isinstance(public.get('content', ''), str):
        raise ValueError('invalid_response')
    return dict(result, done=True, message=public,
                metrics={k: answer.get(k) for k in ('total_duration', 'prompt_eval_count', 'eval_count')})


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError('input_limit')
        value = serve(json.loads(raw))
    except Exception:
        value = {'version': 1, 'error': 'mac_local_inference_unavailable'}
    sys.stdout.write(json.dumps(value, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
