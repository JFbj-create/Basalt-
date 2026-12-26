"""Run the unchanged upstream converter with throttled byte progress events.

Only file IO observations are added; all upstream checks, hashes and exceptions
run as before. No model content is sent through stdout.
"""
import builtins
import json
import os
import runpy
import sys
import threading
import time

PREFIX = "BASALT_CONVERSION_PROGRESS "
lock = threading.Lock()
done = 0
last = 0.0
active = threading.local()


def report(phase, amount, total=None, location=None, section=None, force=False):
    global done, last
    with lock:
        done += amount
        now = time.monotonic()
        if not force and now - last < 0.35:
            return
        last = now
        value = dict(phase=phase, done=done, total=total, unit="bytes")
        if location:
            value["location"] = str(location)
        if section:
            value["section"] = section
        print(PREFIX + json.dumps(value, ensure_ascii=False), flush=True)


class ObservedFile:
    def __init__(self, file, phase, total=None):
        self.file, self.phase, self.total = file, phase, total

    def __getattr__(self, name):
        return getattr(self.file, name)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return self.file.__exit__(*args)

    def read(self, size=-1):
        data = self.file.read(size)
        report(self.phase, len(data), self.total, self.file.name)
        return data

    def write(self, data):
        count = self.file.write(data)
        report(self.phase, count, location=self.file.name)
        return count


def main():
    script, *args = sys.argv[1:]
    sys.path[:0] = [os.path.dirname(script), os.path.dirname(os.path.dirname(script))]
    import model_file
    if "--verify" in args:
        path = args[args.index("--verify") + 1]
        pack = model_file.ModelFile(path)
        total = sum(pack.at(name)[2] for name in pack.names())
        # ModelFile.verify still calculates and compares every SHA-256 itself.
        def observed_open(path, mode="r", *a, **kw):
            file = builtins.open(path, mode, *a, **kw)
            return ObservedFile(file, "verify-sections", total) if mode == "rb" and getattr(active, "verify", False) else file
        model_file.open = observed_open
        original_verify = model_file.ModelFile.verify
        def verify(model, *a, **kw):
            active.verify = True
            try:
                return original_verify(model, *a, **kw)
            finally:
                active.verify = False
                report("verify-sections", 0, total, path, force=True)
        model_file.ModelFile.verify = verify
        report("verify-sections", 0, total, path, force=True)
    else:
        original = model_file.ModelWriter.__init__
        def init(writer, *a, **kw):
            original(writer, *a, **kw)
            writer.f = ObservedFile(writer.f, "convert")
        model_file.ModelWriter.__init__ = init
        original_start = model_file.ModelWriter._start
        def start(writer, name):
            report("convert", 0, location=writer.path, section=name, force=True)
            return original_start(writer, name)
        model_file.ModelWriter._start = start
    sys.argv = [script, *args]
    runpy.run_path(script, run_name="__main__")


if __name__ == "__main__":
    main()
