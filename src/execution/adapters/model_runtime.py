"""Private newline protocol for resident pinned model adapters, not an HTTP service."""
import contextlib
import json
import os
import resource
import sys
import tempfile


def serve_model(load, evaluate, output_key):
    # stdout is protocol-only. Model-path and threading configuration are fixed
    # by startup, never changed by an input request.
    import torch
    threads = int(os.environ.get('RETRIEVAL_MODEL_THREADS', '4'))
    if not 1 <= threads <= 64:
        raise ValueError('Invalid model thread count')
    torch.set_num_threads(threads)
    torch.set_num_interop_threads(1)
    with contextlib.redirect_stdout(sys.stderr):
        tokenizer, model = load(sys.argv[2])
    previous_cpu = 0.0  # First request includes import, integrity check and model load.
    cold = True
    for line in sys.stdin:
        payload = None
        try:
            payload = json.loads(line)
            scratch = payload['scratchPath']
            tempfile.tempdir = scratch
            os.environ['TMPDIR'] = scratch
            before = resource.getrusage(resource.RUSAGE_SELF)
            start_cpu = previous_cpu if cold else before.ru_utime + before.ru_stime
            with contextlib.redirect_stdout(sys.stderr):
                result = evaluate(tokenizer, model, payload)
            after = resource.getrusage(resource.RUSAGE_SELF)
            total_cpu = after.ru_utime + after.ru_stime
            reply = {'id':payload['id'], output_key:result, 'resourceUsage':{
                'cpuMilliseconds':(total_cpu-start_cpu)*1000,
                'peakRssBytes':after.ru_maxrss*1024,
                'cold':cold,
                'method':'resident-rusage-delta-v1; first request includes process startup/load; RSS is process lifetime high-water mark'}}
            cold = False
            previous_cpu = total_cpu
            print(json.dumps(reply), flush=True)
            del reply, result
        except Exception:
            # Do not emit document text, questions, paths or engine exception details.
            print(json.dumps({'id':payload.get('id') if isinstance(payload,dict) else None,
                              'error':'Model input failed'}), flush=True)
        finally:
            payload = None
            line = None
