#!/usr/bin/env python3
"""Archive, restore-check and release one finished acceptance attempt."""
import argparse
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import time


ROOT = Path(os.environ.get("ACCEPTANCE_OWNER_ROOT", Path(__file__).resolve().parents[1])).resolve()
PROJECT_LABEL = "com.docker.compose.project"
APP_SERVICES = {"api", "worker", "web", "hermes", "telegram", "migrate", "acceptance"}
DATA_SERVICES = {"postgres", "redis", "qdrant", "restore-redis", "restore-qdrant"}
VOLUMES = {"postgres-data", "redis-data", "payload-data", "backup-data", "qdrant-data", "restore-redis-data"}
IDLE = """
SELECT (SELECT count(*) FROM workflows.workflow_runs WHERE status NOT IN ('Succeeded','Failed','Cancelled'))
     + (SELECT count(*) FROM experiments.experiments WHERE status IN ('Running','AwaitingApproval','Held'))
     + (SELECT count(*) FROM execution.operation_runs WHERE status NOT IN ('Succeeded','Failed','Cancelled'))
     + (SELECT count(*) FROM execution.jobs WHERE status NOT IN ('Succeeded','Failed','Cancelled'))
     + (SELECT count(*) FROM execution.job_attempts WHERE status='Running');
"""


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def permits_stale_project_network(attached, recorded, project, running, still_exists):
    """Only a stopped container's deleted own default network may be stale."""
    detached = set(attached) - set(recorded)
    return not detached or (
        not running and detached == {project + "_default"} and not still_exists
    )


def docker(*args, **kwargs):
    return subprocess.run(["docker", *args], check=True, **kwargs)


def output(*args):
    return docker(*args, stdout=subprocess.PIPE, text=True).stdout.strip()


def inspect(kind, ids):
    return json.loads(output(kind, "inspect", *ids)) if ids else []


def write(path, document):
    partial = path.with_suffix(path.suffix + ".partial")
    partial.write_text(json.dumps(document, indent=2) + "\n")
    partial.replace(path)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def capture(path, args):
    if path.exists():
        return
    partial = path.with_suffix(path.suffix + ".partial")
    with partial.open("wb") as stream:
        docker(*args, stdout=stream)
    partial.replace(path)


def archive_stream(path, args, combine_logs=False):
    if path.exists():
        return
    partial = path.with_suffix(path.suffix + ".partial")
    with gzip.open(partial, "wb") as stream:
        with subprocess.Popen(["docker", *args], stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT if combine_logs else None) as child:
            shutil.copyfileobj(child.stdout, stream)
            require(child.wait() == 0, f"Capture failed for {path.name}")
    partial.replace(path)


class Attempt:
    def __init__(self, report):
        self.report = report
        attempt = json.loads((report / "attempt.json").read_text())
        self.project = attempt["projectName"]
        require(re.fullmatch(r"personal-platform-acceptance-[0-9]+", self.project), "Invalid project")
        require(attempt["runId"] == report.name and report.name.endswith("-" + self.project.split("-")[-1]),
                "Attempt identity does not match the report")
        require((report / "source.tar.gz").is_file() and (report / "compose.resolved.json").is_file(),
                "Original source and configuration are required")
        self.archive = report / "archive"
        self.archive.mkdir(mode=0o700, exist_ok=True)
        self.filter = f"label={PROJECT_LABEL}={self.project}"
        self.original_inventory = {}
        for name in ("failure-topology.json", "success-topology.json"):
            receipt = report / name
            if receipt.is_file():
                self.original_inventory = json.loads(receipt.read_text())
                require(self.original_inventory["projectName"] == self.project,
                        "Original topology receipt belongs to a different project")

    def snapshot(self):
        containers = inspect("container", output("ps", "-aq", "--no-trunc").split())
        owned = [c for c in containers if (c["Config"]["Labels"] or {}).get(PROJECT_LABEL) == self.project]
        ids = {c["Id"] for c in owned}
        names = {c["Name"].lstrip("/") for c in owned}
        volumes = inspect("volume", output("volume", "ls", "-q", "--filter", self.filter).split())
        networks = inspect("network", output("network", "ls", "-q", "--no-trunc", "--filter", self.filter).split())
        volume_names = {v["Name"] for v in volumes}
        network_names = {n["Name"] for n in networks}
        for item in owned:
            labels = item["Config"]["Labels"]
            service = labels.get("com.docker.compose.service")
            require(labels.get("com.docker.compose.project.working_dir") == str(ROOT)
                    and item["Name"].startswith("/" + self.project + "-")
                    and service in APP_SERVICES | DATA_SERVICES, "Unexpected acceptance container")
            for mount in item["Mounts"]:
                if mount["Type"] == "volume":
                    require(mount["Name"] in volume_names, "Acceptance references a volume outside its project")
                elif mount["Type"] == "bind":
                    require(service == "acceptance" and mount["Destination"] == "/readiness",
                            "Unexpected bind mount")
                    if mount["Source"] != str(self.report):
                        # Docker Desktop rewrites the host path. Read back the
                        # unique run marker through the actual mounted directory.
                        marker = docker("cp", item["Id"] + ":/readiness/attempt.json", "-", stdout=subprocess.PIPE).stdout
                        with tarfile.open(fileobj=io.BytesIO(marker)) as archive:
                            member = archive.next()
                            require(member and member.isfile() and archive.extractfile(member).read()
                                    == (self.report / "attempt.json").read_bytes(), "Acceptance report bind changed")
                else:
                    require(mount["Type"] == "tmpfs", "Unexpected acceptance mount type")
            attached = set(item["NetworkSettings"]["Networks"])
            detached = attached - network_names
            # Docker can retain a stale NetworkSettings entry for a stopped
            # one-off container whose Compose network has been removed.
            if detached:
                exists = bool(output("network", "ls", "-q", "--filter",
                                     f"name=^{self.project}_default$"))
                require(permits_stale_project_network(
                    attached, network_names, self.project, item["State"]["Running"], exists
                ), "Unexpected active or external acceptance network")
        for volume in volumes:
            key = volume["Labels"].get("com.docker.compose.volume")
            require(key in VOLUMES and volume["Name"] == self.project + "_" + key
                    and volume["Driver"] == "local" and not volume["Options"], "Unexpected volume")
        for network in networks:
            require(network["Name"] == self.project + "_default" and network["Driver"] == "bridge"
                    and set(network["Containers"] or {}) <= ids, "Unexpected network or connected consumer")
        for other in containers:
            if other["Id"] in ids:
                continue
            require(not volume_names.intersection(m.get("Name") for m in other["Mounts"])
                    and not network_names.intersection(other["NetworkSettings"]["Networks"]),
                    "An outside container consumes acceptance storage or networking")
            config = other["HostConfig"]
            for mode in ("PidMode", "IpcMode", "NetworkMode", "UTSMode"):
                _, _, ref = (config.get(mode) or "").partition("container:")
                require(not ref or (ref not in names and not any(i.startswith(ref) for i in ids)),
                        "An outside container shares an acceptance namespace")
            for ref in config.get("VolumesFrom") or []:
                source = ref.split(":")[0]
                require(source not in names and not any(i.startswith(source) for i in ids),
                        "An outside container uses acceptance volumes")
            for link in config.get("Links") or []:
                require(link.split(":")[0].lstrip("/") not in names, "An outside container links to acceptance")
        return owned, volumes, networks

    def exact_plan(self, snapshot):
        containers, volumes, networks = snapshot
        return {
            "containers": {c["Id"]: c["Name"] for c in containers},
            "volumes": {v["Name"]: v["CreatedAt"] for v in volumes},
            "networks": {n["Id"]: n["Name"] for n in networks},
        }

    def verify_plan(self, plan, *, partial=False):
        snapshot = self.snapshot()
        current = self.exact_plan(snapshot)
        require(all(current[k].items() <= plan[k].items() if partial else current[k] == plan[k] for k in plan),
                "Resource identity changed since the archive plan")
        return snapshot

    def archive_and_verify(self):
        plan_path = self.archive / "plan.json"
        if not plan_path.exists():
            current = self.snapshot()
            require(any(current), "No physical acceptance resources found")
            plan = self.exact_plan(current)
            for kind, field in (("containers", "containerIds"), ("volumes", "volumeNames"), ("networks", "networkIds")):
                if field in self.original_inventory:
                    require(plan[kind].keys() == set(self.original_inventory[field]),
                            f"Current {kind} differ from the original attempt inventory")
            write(plan_path, plan)
        plan = json.loads(plan_path.read_text())
        containers, volumes, _ = self.verify_plan(plan)
        services = {c["Config"]["Labels"]["com.docker.compose.service"]: c for c in containers}
        require(len(services) == len(containers), "Multiple containers for an acceptance service")
        require(not services.get("acceptance", {}).get("State", {}).get("Running"),
                "The acceptance assertions are still running. Preserve their exit before retirement.")
        marker = self.archive / "quiescent.json"
        postgres = services.get("postgres")
        db_dump = self.archive / "original.sql.gz"
        if not (self.archive / "original-containers.json").exists():
            write(self.archive / "original-containers.json", [
                {"service": name, "id": c["Id"], "image": c["Image"], "state": c["State"]}
                for name, c in services.items()
            ])
        for service, container in services.items():
            archive_stream(self.archive / f"{service}.original.log.gz", ["logs", container["Id"]], combine_logs=True)
        if not marker.exists():
            if postgres and postgres["State"]["Running"]:
                archive_stream(db_dump, ["exec", postgres["Id"], "sh", "-c",
                                         'exec pg_dumpall -U "$POSTGRES_USER" --no-role-passwords'])
                if self.pending(postgres["Id"]):
                    api = services.get("api")
                    require(api and api["State"]["Running"], "API must be available to cancel actual pending work")
                    with Path(__file__).with_name("acceptance-reconcile.mjs").open("rb") as source:
                        receipt = docker("exec", "-i", "-w", "/app", api["Id"], "node", "--input-type=module", "-",
                                         stdin=source, stdout=subprocess.PIPE, text=True)
                    write(self.archive / "reconciliation.json", json.loads(receipt.stdout))
                    for _ in range(60):
                        if not self.pending(postgres["Id"]):
                            break
                        time.sleep(2)
                    if self.pending(postgres["Id"]):
                        self.worker_idle(services.get("worker"))
                        with Path(__file__).with_name("acceptance-reconcile.mjs").open("rb") as source:
                            receipt = docker("exec", "-i", "-w", "/app", api["Id"], "node", "--input-type=module",
                                             "-", "--restore-fixture-leases", stdin=source, stdout=subprocess.PIPE, text=True)
                        write(self.archive / "restore-fixture-reconciliation.json", json.loads(receipt.stdout))
                    require(not self.pending(postgres["Id"]), "Actual work is still pending; leave services running")
            elif postgres:
                require(db_dump.is_file(), "PostgreSQL is stopped and the original dump is missing")
            worker = services.get("worker")
            if self.worker_idle(worker):
                archive_stream(self.archive / "worker-tmp.tar.gz",
                               ["exec", worker["Id"], "tar", "-cf", "-", "-C", "/tmp", "."])
            write(marker, {"activeWork": 0, "workerDescendants": 0})
        # Fence admissions before checking again. Never restart/stop Worker while
        # the acceptance client is running in its PID namespace.
        self.verify_plan(plan)
        self.stop_services(services, ("web", "telegram", "hermes", "api"))
        if postgres and postgres["State"]["Running"]:
            require(not self.pending(postgres["Id"]), "New work appeared while closing acceptance inputs")
        self.worker_idle(services.get("worker"))
        self.stop_services(services, ("worker", "postgres", "redis", "qdrant", "restore-redis", "restore-qdrant"))
        containers, volumes, _ = self.verify_plan(plan)
        require(all(not c["State"]["Running"] for c in containers), "Acceptance is still running")
        metadata = []
        for container in containers:
            service = container["Config"]["Labels"]["com.docker.compose.service"]
            cid = container["Id"]
            archive_stream(self.archive / f"{service}.final.log.gz", ["logs", cid], combine_logs=True)
            changes = output("diff", cid).splitlines()
            (self.archive / f"{service}.diff").write_text("\n".join(changes) + "\n")
            # Preserve additions and modified files, with directory metadata in the tar.
            # Mount contents are archived separately; deleted paths remain in the diff.
            paths = []
            mounts = {m["Destination"] for m in container["Mounts"]}
            for entry in sorted(changes, key=len):
                kind, path = entry.split(" ", 1)
                if kind == "D" or any(path == p or path.startswith(p + "/") for p in mounts | set(paths)):
                    continue
                if kind == "C" and any(row[2:].startswith(path + "/") for row in changes):
                    continue
                archive_stream(self.archive / f"{service}.writable-{len(paths)}.tar.gz", ["cp", f"{cid}:{path}", "-"])
                paths.append(path)
            metadata.append({"service": service, "id": cid, "image": container["Image"],
                             "writablePaths": paths, "state": container["State"]})
        write(self.archive / "containers.json", metadata)
        names = sorted(v["Name"] for v in volumes)
        if names:
            app = next((c for service, c in services.items() if service in APP_SERVICES), None)
            self.verify_volumes(names, app["Image"] if app else "personal-platform:acceptance")
        if db_dump.exists():
            self.verify_postgres(db_dump, postgres["Image"])
        files = [p for p in self.archive.iterdir() if p.is_file() and not p.name.endswith(".partial")]
        files.extend(p for p in self.report.rglob("*")
                     if p.is_file() and not p.is_relative_to(self.archive) and not p.name.endswith(".partial"))
        write(self.archive / "verified.json", {
            "plan": plan, "sha256": {str(p.relative_to(self.report)): digest(p) for p in sorted(files)},
            "volumeRestoreCompared": bool(names), "originalPostgresReplayed": db_dump.exists(),
        })

    @staticmethod
    def stop_services(services, names):
        for name in names:
            if name in services and services[name]["State"]["Running"]:
                docker("stop", "--timeout", "30", services[name]["Id"])

    @staticmethod
    def worker_idle(worker):
        if worker and worker["State"]["Running"]:
            processes = output("top", worker["Id"], "-eo", "pid,comm,args").splitlines()[1:]
            require(len(processes) == 1 and "node dist/src/execution/main.js" in processes[0],
                    "Worker still has descendants; leave the Worker running")
            return True
        return False

    @staticmethod
    def pending(postgres):
        result = docker("exec", "-i", postgres, "sh", "-c",
                        'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
                        input=IDLE, text=True, stdout=subprocess.PIPE)
        return int(result.stdout.strip())

    def verify_volumes(self, names, image):
        reader = ["run", "--rm", "--network", "none", "--read-only", "--user", "0:0"]
        source = [arg for name in names for arg in ("--mount", f"type=volume,src={name},dst=/data/{name},readonly")]
        tar = ["--entrypoint", "tar", image]
        archive = self.archive / "volumes.tar.gz"
        capture(archive, [*reader, *source, *tar, "--sparse", "--numeric-owner", "-czf", "-", "-C", "/data", *names])
        with archive.open("rb") as stream:
            docker(*reader, *source, "-i", *tar, "--compare", "--gzip", "--numeric-owner", "-f", "-", "-C", "/data",
                   stdin=stream)
        # Extract into the helper's private tmpfs and compare every archived member.
        shell = 'tar --extract --gzip --numeric-owner --file=/archive/volumes.tar.gz -C /restore && exec tar --compare --gzip --numeric-owner --file=/archive/volumes.tar.gz -C /restore'
        docker(*reader, "--tmpfs", "/restore:rw,size=2g",
               "--mount", f"type=bind,src={archive},dst=/archive/volumes.tar.gz,readonly",
               "--entrypoint", "sh", image, "-ec", shell)

    def verify_postgres(self, dump, image):
        name = self.project + "-archive-replay"
        label = f"personal-platform.acceptance-replay={self.report.name}"
        existing = output("ps", "-aq", "--no-trunc", "--filter", f"label={label}").split()
        require(len(existing) <= 1, "Unexpected archive replay containers")
        if existing:
            item, = inspect("container", existing)
            require(item["Name"] == "/" + name and item["Image"] == image
                    and item["HostConfig"]["NetworkMode"] == "none", "Unexpected archive replay identity")
            docker("rm", "-f", item["Id"])
        cid = output("run", "-d", "--name", name, "--network", "none", "--label", label,
                     "--tmpfs", "/var/lib/postgresql/data:rw,size=2g",
                     "-e", "POSTGRES_USER=archive_replay_admin", "-e", "POSTGRES_DB=postgres",
                     "-e", "POSTGRES_HOST_AUTH_METHOD=trust", image)
        try:
            for _ in range(60):
                check = subprocess.run(["docker", "exec", cid, "pg_isready", "-h", "127.0.0.1",
                                        "-U", "archive_replay_admin"], stdout=subprocess.DEVNULL)
                if check.returncode == 0:
                    break
                time.sleep(1)
            else:
                raise RuntimeError("Archive replay PostgreSQL did not start")
            with gzip.open(dump, "rb") as stream:
                with subprocess.Popen(["docker", "exec", "-i", cid, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1",
                                       "-U", "archive_replay_admin", "-d", "postgres"],
                                      stdin=subprocess.PIPE, stdout=subprocess.DEVNULL) as restore:
                    shutil.copyfileobj(stream, restore.stdin)
                    restore.stdin.close()
                    require(restore.wait() == 0, "Original PostgreSQL dump did not replay")
        finally:
            docker("stop", "--timeout", "30", cid)
            docker("rm", cid)

    def retire(self):
        verified_path = self.archive / "verified.json"
        if not verified_path.exists():
            self.archive_and_verify()
        verified = json.loads(verified_path.read_text())
        for relative, expected in verified["sha256"].items():
            path = (self.report / relative).resolve()
            require(path.is_relative_to(self.report) and digest(path) == expected, "Archive checksum mismatch")
        plan = verified["plan"]
        containers, volumes, networks = self.verify_plan(plan, partial=True)
        require(all(not c["State"]["Running"] for c in containers), "An archived container restarted")
        for container in containers:
            docker("rm", container["Id"])
        for volume in volumes:
            name = volume["Name"]
            require(not output("ps", "-aq", "--filter", f"volume={name}"), "Volume acquired a consumer")
            docker("volume", "rm", name)
        for network in networks:
            docker("network", "rm", network["Id"])
        require(not any(self.snapshot()), "Acceptance resources remain")
        write(self.report / "retired.json", verified)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path, help="Exact attempt directory inside acceptance-reports")
    args = parser.parse_args()
    reports = (ROOT / "acceptance-reports").resolve()
    report = args.report.resolve(strict=True)
    require(report.parent == reports, "Use an attempt directory in this checkout's acceptance-reports")
    git_dir = Path(subprocess.check_output(
        ["git", "-C", ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"], text=True).strip())
    with (git_dir / "docker-acceptance.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        Attempt(report).retire()
    print(f"Archived and retired {report.name}. Original results are in {report}.")


if __name__ == "__main__":
    main()
