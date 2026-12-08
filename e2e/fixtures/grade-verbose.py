"""Like grade.py, but prints a line per case (the grading log shown on linked issues, MS-62)."""
import json, os, sys, importlib.util

sub, data, out = sys.argv[1], sys.argv[2], sys.argv[3]
files = [f for f in os.listdir(sub) if f.endswith(".py")]
spec = importlib.util.spec_from_file_location("solution", os.path.join(sub, files[0]))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

cases = [((1, 2), 3), ((-1, 1), 0), ((10, 5), 15), ((2.5, 2.5), 5.0)]
ok = 0
for i, (args, want) in enumerate(cases, 1):
    got = mod.add(*args)
    ok += got == want
    print(f"case_{i}: add{args} = {got} (want {want})", flush=True)
score = ok / len(cases)
print(f"score = {score}", flush=True)
msg = "全部通過" if score == 1 else f"通過 {ok}/{len(cases)} 個測試"
json.dump({"passed": score == 1, "score": score, "message": msg, "details": []}, open(os.path.join(out, "result.json"), "w"), ensure_ascii=False)
