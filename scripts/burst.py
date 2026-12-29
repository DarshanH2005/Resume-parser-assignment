from pathlib import Path
import subprocess as sp, json, uuid, sys, math, statistics

root = Path.cwd()
args = "--network container:sc-burst-pg --cpus=1 --memory=1g --memory-swap=1g -e QUEUE_MODE=vercel -e QUEUE_REGION=iad1 -e VERCEL_CLI_VERSION=69.10.0 -e VERCEL_QUEUE_BASE_URL=http://127.0.0.1:5793 -e VERCEL_QUEUE_TOKEN=vc-dev-token -e NODE_ENV=development -e DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres".split()
for path, target in [
    ("scripts/burst.mjs", "/app/burst.mjs"),
    ("demo-resumes/01-maya-rao-professional.pdf", "/sample.pdf"),
]:
    args += ["--mount", f"type=bind,source={root/path},target={target},readonly"]


def peak(events):
    active = best = 0
    for _, v in sorted([(a, 1) for a, b in events] + [(b, -1) for a, b in events]):
        active += v
        best = max(active, best)
    return best


def test(
    n,
    slots,
    cap=0,
    mode="poll",
    live=False,
    count=15,
    fail=False,
    assess=False,
    warm=False,
):
    run = uuid.uuid4().hex
    config = dict(
        run=run,
        n=n,
        slots=slots,
        cap=cap,
        mode=mode,
        live=live,
        count=count,
        fail=fail,
        assess=assess,
        warm=warm,
    )
    workers = []
    for i in range(n):
        p = sp.Popen(
            [
                "docker",
                "run",
                "--rm",
                "-i",
                *args,
                "-e",
                "TRIAL=" + json.dumps(dict(config, id=i)),
                "sc-burst:local",
                "node",
                "burst.mjs",
            ],
            stdin=sp.PIPE,
            stdout=sp.PIPE,
            stderr=sp.STDOUT,
            text=True,
        )
        if live:
            p.stdin.write(
                next(
                    x.split("=", 1)[1].strip().strip(chr(34)).strip(chr(39))
                    for x in Path(".env").read_text(encoding="utf-8-sig").splitlines()
                    if x.startswith("OPENAI_API_KEY=")
                )
            )
        p.stdin.close()
        workers.append(p)
    reports = []
    for p in workers:
        p.wait(timeout=145)
        result = p.stdout.read()
        if p.returncode:
            print(
                "error", p.returncode, result[:440] if not live else "live run stopped"
            )
            sys.exit(1)
        reports.append(json.loads(result.strip().splitlines()[-1]))
    items = [x for r in reports for x in r["completed"]]
    times = sorted(x["ms"] for x in items if x["ok"])
    reads = sum([x["reads"] for x in reports], [])
    models = sum([x["models"] for x in reports], [])
    summary = dict(
        ready=len(times),
        valid=sum(x["valid"] for x in items),
        failed=len(items) - len(times),
        p50=statistics.median(times),
        p95=times[math.ceil(0.95 * len(times)) - 1],
        last=times[-1],
        rpm=round(60000 * len(times) / times[-1], 1),
        pythonPeak=peak(reads),
        apiPeak=peak(models),
        peakMiB=[r["peakMiB"] for r in reports],
        cpuMs=sum(r["cpuMs"] for r in reports),
        requests=sum(r["requests"] for r in reports),
        tokens=sum(r["tokens"] for r in reports),
        retries=sum(r["deferrals"] for r in reports),
    )
    print(mode, n, slots, cap, "live" if live else "mock", summary, flush=True)
    with open("output/benchmarks/worker-bursts-" + sys.argv[1] + ".jsonl", "a") as f:
        print(json.dumps(dict(config=config, summary=summary, workers=reports)), file=f)
    if live and (summary["valid"] != count or summary["requests"] != count):
        sys.exit(2)


if sys.argv[1] == "check":
    test(1, 5, count=5, fail=True)
elif sys.argv[1] == "warm-check":
    test(1, 15, 1, count=15, fail=True, warm=True)
elif sys.argv[1] == "live":
    for n, s, c, m in [
        (1, 15, 0, "poll"),
        (3, 5, 0, "poll"),
        (1, 15, 2, "poll"),
        (1, 8, 0, "poll"),
        (1, 2, 0, "poll"),
        (1, 15, 2, "db"),
        (1, 15, 2, "direct"),
        (1, 15, 2, "dispatch"),
    ]:
        test(n, s, c, m, live=True)
elif sys.argv[1] == "warm-live":
    for mode, slots, assess in [
        ("poll", 15, False),
        ("push", 15, False),
        ("poll", 8, False),
        ("poll", 15, True),
    ]:
        test(1, slots, 1, mode, live=True, warm=True, assess=assess)
elif sys.argv[1] == "simulation":
    for n, s in [(1, 15), (3, 5), (1, 20), (1, 25), (1, 30), (1, 50), (2, 25), (5, 10)]:
        test(n, s, 1, count=50, warm=True)
