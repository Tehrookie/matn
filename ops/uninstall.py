#!/usr/bin/env python3
"""Plan or remove this platform installation on a Linux Docker host."""

import argparse
import fcntl
import hashlib
import json
import os
from contextlib import contextmanager
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys

PROJECT = "com.docker.compose.project"
WORKDIR = PROJECT + ".working_dir"
ROOT = Path(__file__).resolve().parents[1]
SCHEMA = "personal-platform-uninstall-v2"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def command(*args, env=None, missing=None):
    result = subprocess.run(args, env=env, text=True, capture_output=True)
    if result.returncode:
        if missing and missing in result.stderr:
            return None
        # Docker and Hermes may mention configuration contents in errors.
        raise ValueError(f"{' '.join(args[:3])} failed with exit {result.returncode}")
    return result.stdout.strip()


def docker(*args, **kwargs):
    return command("docker", *args, **kwargs)


def inspect(kind, refs):
    if not refs:
        return []
    return json.loads(docker(kind, "inspect", *refs))


def inside(path, root):
    return path == root or root in path.parents


def canonical(path):
    path = Path(os.path.abspath(Path(path).expanduser()))
    require(path == path.resolve(), f"Use a canonical path without symlinks: {path}")
    return path


def path_record(path, protected):
    require(not any(inside(item, path) or inside(path, item) for item in protected),
            f"Path intersects protected storage: {path}")
    try:
        item = path.lstat()
    except FileNotFoundError:
        return None
    require(stat.S_ISREG(item.st_mode) or stat.S_ISDIR(item.st_mode),
            f"Expected a regular file or directory: {path}")
    require(item.st_uid == os.geteuid(), f"Run as the owner of {path}")
    return {"path": str(path), "device": item.st_dev, "inode": item.st_ino, "mode": stat.S_IFMT(item.st_mode)}


def mounts():
    def unescape(value):
        return re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), value)
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        yield Path(unescape(line.split()[4]))


def docker_host():
    context = docker("context", "show")
    config, = json.loads(docker("context", "inspect", context))
    endpoint = config["Endpoints"]["docker"]["Host"]
    if not os.environ.get("DOCKER_CONTEXT"):
        endpoint = os.environ.get("DOCKER_HOST") or endpoint
    require(endpoint.startswith("unix://"), "Run on the Docker host using a local Unix socket")
    info = json.loads(docker("info", "--format", "{{json .}}"))
    require(info.get("ID") and info.get("DockerRootDir"), "Docker daemon identity is unavailable")
    return {"context": context, "endpoint": endpoint, "id": info["ID"], "root": info["DockerRootDir"]}


def platform_root(root):
    package = json.loads((root / "package.json").read_text())
    require(package.get("name") == "personal-processing-platform" and (root / "compose.yaml").is_file(),
            f"Expected the platform installation root: {root}")


@contextmanager
def acceptance_lock(root):
    result = subprocess.run(["git", "-C", str(root), "rev-parse", "--show-toplevel",
                             "--path-format=absolute", "--git-common-dir"],
                            text=True, capture_output=True) if root.is_dir() and shutil.which("git") else None
    lines = result.stdout.splitlines() if result and result.returncode == 0 else []
    if len(lines) != 2 or lines[0] != str(root):
        yield
        return
    common = Path(lines[1])
    require(inside(common, root), "Unregister linked Git worktrees with Git before removing their installation")
    worktrees = command("git", "-C", str(root), "worktree", "list", "--porcelain", "-z")
    require(sum(field.startswith("worktree ") for field in worktrees.split("\0")) == 1,
            "The installation Git repository still owns other worktrees")
    with (common / "docker-acceptance.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def images(refs, foreign):
    rows = []
    image_ids = {item["Image"] for item in foreign}
    for ref in sorted(refs):
        item = docker("image", "inspect", ref, missing="No such image")
        if item is None:
            continue
        image, = json.loads(item)
        require(image["Id"] not in image_ids, f"Image has a container outside this installation: {ref}")
        rows.append({"ref": ref, "id": image["Id"]})
    return rows


def builders(names, current):
    rows = []
    for name in names:
        value = docker("buildx", "inspect", name, missing="no builder")
        if value is None:
            continue
        require(re.search(r"^Driver:\s+docker-container\s*$", value, re.M),
                f"Expected a dedicated docker-container builder: {name}")
        # Buildx can point at another daemon. Resolve each node endpoint first.
        endpoints = re.findall(r"^Endpoint:\s+(\S+)", value, re.M)
        require(endpoints, f"No endpoint reported for builder {name}")
        for endpoint in endpoints:
            if "://" not in endpoint:
                config, = json.loads(docker("context", "inspect", endpoint))
                endpoint = config["Endpoints"]["docker"]["Host"]
            require(endpoint == current, f"Builder {name} has a node on a different Docker endpoint")
        rows.append({"name": name, "endpoints": endpoints})
    return rows


def hermes(home, root):
    if home is None:
        return None
    config = home / "config.yaml"
    require(not config.is_symlink(), f"Expected a regular Hermes config: {config}")
    entry = None
    if config.is_file():
        value = config.read_bytes()
        section = re.search(rb"(?m)^mcp_servers:[ \t]*$", value)
        block = b""
        if section:
            block = re.split(rb"(?m)^[^ \t\r\n#]", value[section.end():], maxsplit=1)[0]
        match = re.search(rb"(?m)^( +)['\"]?personal_platform['\"]?[ \t]*:[ \t]*$", block)
        if match:
            children = []
            for line in block[match.end():].splitlines():
                if line.strip() and not line.startswith(match[1] + b" "):
                    break
                children.append(line)
            expected = rb"(?m)^ +- ['\"]?--project-directory['\"]?[ \t]*\n +- ['\"]?" + re.escape(os.fsencode(root)) + rb"/?['\"]?[ \t]*$"
            require(re.search(expected, b"\n".join(children)),
                    "The Hermes registration does not reference this installation path")
            require(shutil.which("hermes"), "Hermes CLI is required to remove the MCP registration")
            entry = {"home": str(home), "configSha256": hashlib.sha256(value).hexdigest()}
        elif re.search(rb"\bpersonal_platform['\"]?[ \t]*:", block or value):
            raise ValueError("Unrecognized Hermes registration format; inspect it before continuing")
    return entry


def volume_record(item):
    return {"name": item["Name"], "created": item.get("CreatedAt"),
            "project": (item.get("Labels") or {}).get(PROJECT),
            "driver": item["Driver"], "mountpoint": item["Mountpoint"],
            "device": (item.get("Options") or {}).get("device")}


def snapshot(selection):
    root = canonical(selection["root"])
    host = docker_host()
    projects = set(selection["projects"])
    containers = inspect("container", docker("container", "ls", "-aq", "--no-trunc").splitlines())
    selected, foreign = [], []
    refs = set(selection["images"])
    for item in containers:
        labels = item["Config"].get("Labels") or {}
        project, location = labels.get(PROJECT), labels.get(WORKDIR)
        same_root = bool(location) and Path(location).resolve() == root
        if same_root and project and re.fullmatch(r"personal-platform-(?:acceptance|quality)-[0-9]+", project):
            projects.add(project)
        if project in projects:
            require(same_root, f"Compose project {project} also belongs to a different or unknown directory")
            selected.append(item)
        else:
            foreign.append(item)

    volumes, networks = [], []
    active_projects = {(item["Config"].get("Labels") or {}).get(PROJECT) for item in selected}
    for project in sorted(projects):
        volume_names = docker("volume", "ls", "-q", "--filter", f"label={PROJECT}={project}").splitlines()
        for item in inspect("volume", volume_names):
            require(project in active_projects or project in selection["confirmedProjects"],
                    f"Confirm orphan resources with --project {project} after verifying ownership")
            name = item["Name"]
            require(not any(mount.get("Name") == name for container in foreign for mount in container.get("Mounts", [])),
                    f"Volume has a container outside this installation: {name}")
            require((item.get("Labels") or {}).get(PROJECT) == project, f"Volume ownership changed: {name}")
            volumes.append(volume_record(item))
        network_ids = docker("network", "ls", "-q", "--no-trunc", "--filter", f"label={PROJECT}={project}").splitlines()
        for item in inspect("network", network_ids):
            require(project in active_projects or project in selection["confirmedProjects"],
                    f"Confirm orphan resources with --project {project} after verifying ownership")
            require(set(item.get("Containers") or {}) <= {container["Id"] for container in selected},
                    f"Network has a container outside this installation: {item['Name']}")
            networks.append({"id": item["Id"], "name": item["Name"], "project": project})

    hermes_home = canonical(selection["hermesHome"]) if selection["hermesHome"] else None
    registration = hermes(hermes_home, root)
    paths = sorted({canonical(path) for path in [root, *selection["paths"]]})
    protected = [Path(item).resolve() for item in [host["root"], "/usr", "/etc", "/var/lib/containerd",
                                                    "/dev", "/proc", "/sys", "/run", "/boot"]]
    protected += [Path(mount["Source"]).resolve() for item in foreign for mount in item.get("Mounts", [])
                  if mount.get("Type") == "bind"]
    # Named local volumes may bind a host directory even while no container is attached.
    selected_names = {item["name"] for item in volumes}
    other_names = sorted(set(docker("volume", "ls", "-q").splitlines()) - selected_names)
    for volume in inspect("volume", other_names):
        device = (volume.get("Options") or {}).get("device", "")
        if volume["Driver"] == "local" and device.startswith("/"):
            protected.append(Path(device).resolve())
    require(not any(inside(Path.home().resolve(), path) or path in {Path("/opt"), Path("/srv"), Path("/tmp"), Path("/var"), Path("/var/lib")}
                    or (hermes_home and inside(hermes_home, path)) for path in paths),
            "Choose a dedicated installation directory and individually owned extra paths")
    mounted_paths = list(mounts())
    files = []
    for path in paths:
        record = path_record(path, protected)
        if record is None or any(other != path and inside(path, other) for other in paths):
            continue
        require(not any(inside(mount, path) for mount in mounted_paths), f"Unmount filesystems beneath {path} first")
        files.append(record)
    bind_paths = {Path(mount["Source"]).resolve() for item in selected for mount in item.get("Mounts", [])
                  if mount.get("Type") == "bind" and mount.get("RW")}
    bind_paths.update(Path(item["device"]).resolve() for item in volumes
                      if item["driver"] == "local" and item["device"] and item["device"].startswith("/"))
    return {
        "host": host, "projects": sorted(projects),
        "bindPathsOutsidePlan": sorted(str(path) for path in bind_paths
                                       if not any(inside(path, Path(item["path"])) for item in files)),
        "containers": sorted([{"id": i["Id"], "name": i["Name"]} for i in selected], key=lambda item: item["id"]),
        "volumes": sorted(volumes, key=lambda item: item["name"]),
        "networks": sorted(networks, key=lambda item: item["id"]),
        "images": images(refs, foreign),
        "builders": builders(selection["builders"], host["endpoint"]), "hermes": registration, "files": files,
    }


def save_plan(path, selection):
    root = canonical(selection["root"])
    platform_root(root)
    with acceptance_lock(root):
        state = snapshot(selection)
        selection["confirmedProjects"] = state["projects"]
        selection["projects"] = state["projects"]
        require(not any(inside(path, Path(item["path"])) for item in state["files"]),
                "Save the plan outside every directory being removed")
        with open(path, "x", opener=lambda name, flags: os.open(name, flags, 0o600)) as report:
            json.dump({"schema": SCHEMA, "selection": selection, "resources": state}, report, indent=2)
            report.write("\n")
    print(json.dumps(state, indent=2))


def apply_plan(path):
    with path.open() as report:
        metadata = os.fstat(report.fileno())
        require(stat.S_ISREG(metadata.st_mode) and metadata.st_uid == os.geteuid()
                and metadata.st_mode & 0o077 == 0, "Use a private plan owned by the current user")
        fcntl.flock(report, fcntl.LOCK_EX | fcntl.LOCK_NB)
        remove_installation(path, json.load(report))


def remove_installation(path, plan):
    require(plan.get("schema") == SCHEMA, "Invalid uninstall plan schema")
    selected, expected = plan["selection"], plan["resources"]
    root = canonical(selected["root"])
    with acceptance_lock(root):
        current = snapshot(selected)
        require(current["host"] == expected["host"], "Docker daemon differs from the reviewed plan")
        require(set(current["projects"]) <= set(expected["projects"]), "Compose projects changed; create a new plan")
        groups = ("containers", "volumes", "networks", "images", "builders", "files")
        for group in groups:
            require(all(item in expected[group] for item in current[group]), f"{group} changed; create a new plan")
        require(current["hermes"] is None or current["hermes"] == expected["hermes"],
                "Hermes config changed; create a new plan")
        require(not any(inside(path, Path(item["path"])) for item in current["files"]), "Plan is inside a deletion path")

        require(set(current["bindPathsOutsidePlan"]) <= set(expected["bindPathsOutsidePlan"]),
                "Installation bind mounts changed; create a new plan")

        if current["hermes"]:
            env = {**os.environ, "HERMES_HOME": current["hermes"]["home"]}
            command("hermes", "mcp", "remove", "personal_platform", env=env)
        ids = [item["id"] for item in current["containers"]]
        if ids:
            docker("container", "stop", *ids)
            docker("container", "rm", *ids)
        for item in current["networks"]:
            docker("network", "rm", item["id"])
        for item in current["volumes"]:
            found, = inspect("volume", [item["name"]])
            require(volume_record(found) == item, f"Volume changed: {item['name']}")
            docker("volume", "rm", item["name"])
        for item in current["builders"]:
            docker("buildx", "rm", "--force", item["name"])
        for item in current["images"]:
            require(images([item["ref"]], []) in ([item], []), f"Image changed: {item['ref']}")
            docker("image", "rm", item["ref"], missing="No such image")
        os.chdir("/")
        for item in current["files"]:
            target = Path(item["path"])
            require(canonical(target) == target and path_record(target, []) == item, f"Path changed: {target}")
            require(not any(inside(mount, target) for mount in mounts()), f"Unmount filesystems beneath {target} first")
            if item["mode"] == stat.S_IFDIR:
                shutil.rmtree(target)
            else:
                target.unlink()
        remaining = snapshot(selected)
        require(not any(remaining[group] for group in groups) and not remaining["hermes"],
                "Installation resources remain; review the plan and the Docker/Hermes state")
    print("Planned installation resources are gone.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="action", required=True)
    plan = subparsers.add_parser("plan", help="Save an inventory without removing resources")
    plan.add_argument("--root", type=canonical, default=ROOT)
    plan.add_argument("--project", action="append", help="Exact Compose project (default: personal-platform)")
    plan.add_argument("--path", type=canonical, action="append", default=[], help="Additional installation-owned file or directory")
    plan.add_argument("--image", action="append", default=[], help="Additional installation-owned image tag")
    plan.add_argument("--builder", action="append", default=[], help="Dedicated local docker-container builder")
    plan.add_argument("--hermes-home", type=canonical, help="Hermes home to clean up")
    plan.add_argument("--plan", type=canonical, required=True)
    apply = subparsers.add_parser("apply", help="Remove the resources listed in a reviewed inventory")
    apply.add_argument("--plan", type=canonical, required=True)
    args = parser.parse_args()
    if not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT"):
        os.environ["DOCKER_CONTEXT"] = docker("context", "show")
    if args.action == "apply":
        apply_plan(args.plan)
        return
    projects = args.project or ["personal-platform"]
    require(all(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name) for name in [*projects, *args.builder]),
            "Invalid Docker project or builder name")
    require(all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]*:[A-Za-z0-9_][A-Za-z0-9._-]*", ref)
                and not re.fullmatch(r"sha256:[a-f0-9]{64}", ref) for ref in args.image),
            "Specify images as exact repository:tag references")
    save_plan(args.plan, {
        "root": str(args.root), "projects": sorted(set(projects)), "paths": list(map(str, args.path)),
        "images": args.image, "builders": sorted(set(args.builder)),
        "hermesHome": str(args.hermes_home) if args.hermes_home else None, "confirmedProjects": args.project or [],
    })


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"Uninstall stopped: {error}")
