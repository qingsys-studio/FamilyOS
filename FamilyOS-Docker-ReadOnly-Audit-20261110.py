# -*- coding: utf-8 -*-
"""Family OS Docker inventory (read-only), Python 3.8+, Windows/Linux.

Reads Docker metadata only and writes locally sanitized CSV/TXT/ZIP artifacts.
No Docker mutations. No Config.Env, passwords, full inspect JSON, or env files are requested.
"""
import argparse
import csv
import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile
from collections import defaultdict

SAFE_CONTAINER_TEMPLATE = (
    '{"Name":{{json .Name}},'
    '"Status":{{json .State.Status}},'
    '"Health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}},'
    '"RestartPolicy":{{json .HostConfig.RestartPolicy.Name}},'
    '"Image":{{json .Config.Image}},'
    '"ComposeProject":{{with .Config.Labels}}{{json (index . "com.docker.compose.project")}}{{else}}null{{end}},'
    '"ComposeService":{{with .Config.Labels}}{{json (index . "com.docker.compose.service")}}{{else}}null{{end}},'
    '"ComposeFiles":{{with .Config.Labels}}{{json (index . "com.docker.compose.project.config_files")}}{{else}}null{{end}},'
    '"Mounts":{{json .Mounts}},'
    '"Networks":{{json .NetworkSettings.Networks}}}'
)
SAFE_VOLUME_TEMPLATE = (
    '{"Name":{{json .Name}},"Driver":{{json .Driver}},'
    '"ComposeProject":{{with .Labels}}{{json (index . "com.docker.compose.project")}}{{else}}null{{end}}}'
)
SAFE_NETWORK_TEMPLATE = (
    '{"Name":{{json .Name}},"Driver":{{json .Driver}},'
    '"ComposeProject":{{with .Labels}}{{json (index . "com.docker.compose.project")}}{{else}}null{{end}}}'
)


def docker(*args, optional=False):
    cmd = ["docker"] + list(args)
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          universal_newlines=True, encoding="utf-8", errors="replace", shell=False)
    if proc.returncode != 0:
        if optional:
            return None
        # Deliberately do NOT dump raw stdout/stderr; they may contain private host details.
        raise RuntimeError("Docker metadata query failed (exit %d): docker %s" %
                           (proc.returncode, " ".join(args[:3])))
    return proc.stdout


def parse_json_lines(s, source):
    rows = []
    for index, line in enumerate(s.splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if not isinstance(obj, dict):
                raise ValueError("not object")
            rows.append(obj)
        except (ValueError, json.JSONDecodeError) as exc:
            raise RuntimeError("Unexpected %s JSON at line %d (not saved): %s" %
                               (source, index, type(exc).__name__))
    return rows


def parse_one_json(s, source):
    try:
        value = json.loads(s.strip())
    except (ValueError, json.JSONDecodeError) as exc:
        raise RuntimeError("Unexpected %s metadata JSON (not saved): %s" %
                           (source, type(exc).__name__))
    if not isinstance(value, dict):
        raise RuntimeError("Unexpected %s metadata type" % source)
    return value


def csv_output(path, headers, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=headers, extrasaction="ignore", lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({key: row.get(key, "") for key in headers})


def safestr(value):
    return "" if value is None else str(value)


def get_container_rows():
    ps = parse_json_lines(docker("ps", "-a", "--no-trunc", "--format", "{{json .}}"), "ps")
    rows = []
    mount_links = defaultdict(list)
    network_links = defaultdict(list)
    for item in ps:
        cid = safestr(item.get("ID"))
        if not cid:
            raise RuntimeError("Container list is missing an ID")
        raw = docker("inspect", "--type", "container", "--format", SAFE_CONTAINER_TEMPLATE, cid)
        meta = parse_one_json(raw, "container inspect")
        name = safestr(meta.get("Name")).lstrip("/")
        mounts = meta.get("Mounts") or []
        networks = meta.get("Networks") or {}
        if not isinstance(mounts, list) or not isinstance(networks, dict):
            raise RuntimeError("Unexpected mounts/network metadata types")
        mount_desc = []
        for mount in mounts:
            if not isinstance(mount, dict):
                continue
            mount_type = safestr(mount.get("Type"))
            mount_name = safestr(mount.get("Name"))
            dest = safestr(mount.get("Destination"))
            if mount_type == "volume" and mount_name:
                mount_links[mount_name].append(name)
                mount_desc.append("volume:%s=>%s" % (mount_name, dest))
            elif mount_type == "bind":
                # Do not copy bind source paths into shared reports.
                mount_desc.append("bind:=>%s" % dest)
            else:
                mount_desc.append("%s:%s=>%s" % (mount_type, mount_name, dest))
        for network_name in networks.keys():
            network_links[network_name].append(name)
        rows.append({
            "Name": name,
            "ID": cid[:12],
            "State": safestr(meta.get("Status")),
            "Health": safestr(meta.get("Health")),
            "RestartPolicy": safestr(meta.get("RestartPolicy")),
            "Image": safestr(meta.get("Image")),
            "Ports": safestr(item.get("Ports")),
            "ComposeProject": safestr(meta.get("ComposeProject")),
            "ComposeService": safestr(meta.get("ComposeService")),
            "ComposeFiles": safestr(meta.get("ComposeFiles")),
            "Mounts": "; ".join(mount_desc),
            "Networks": "; ".join(sorted(networks.keys())),
        })
    return rows, mount_links, network_links


def get_compose():
    raw = docker("compose", "ls", "-a", "--format", "json", optional=True)
    if raw is None:
        return [], "docker compose ls unavailable; container Compose labels still collected"
    if not raw.strip():
        return [], ""
    try:
        data = json.loads(raw)
        if not isinstance(data, list):
            raise ValueError("not an array")
        return [dict(Name=safestr(x.get("Name")), Status=safestr(x.get("Status")),
                     ConfigFiles=safestr(x.get("ConfigFiles"))) for x in data if isinstance(x, dict)], ""
    except (ValueError, json.JSONDecodeError):
        return [], "docker compose ls returned non-JSON output; container Compose labels still collected"


def get_volumes(links):
    names = [line.strip() for line in docker("volume", "ls", "-q").splitlines() if line.strip()]
    rows = []
    for name in names:
        meta = parse_one_json(docker("volume", "inspect", "--format", SAFE_VOLUME_TEMPLATE, name), "volume inspect")
        refs = sorted(set(links.get(name, [])))
        rows.append(dict(Name=name, Driver=safestr(meta.get("Driver")),
                         ComposeProject=safestr(meta.get("ComposeProject")),
                         AttachedContainers="; ".join(refs), ReferencedByExistingContainer=bool(refs)))
    return rows


def get_networks(links):
    names = [line.strip() for line in docker("network", "ls", "--format", "{{.Name}}").splitlines() if line.strip()]
    rows = []
    for name in names:
        meta = parse_one_json(docker("network", "inspect", "--format", SAFE_NETWORK_TEMPLATE, name), "network inspect")
        refs = sorted(set(links.get(name, [])))
        rows.append(dict(Name=name, Driver=safestr(meta.get("Driver")),
                         ComposeProject=safestr(meta.get("ComposeProject")),
                         AttachedContainers="; ".join(refs), ReferencedByExistingContainer=bool(refs)))
    return rows


def get_images():
    raw = docker("image", "ls", "-a", "--no-trunc", "--format", "{{json .}}")
    return [dict(Repository=safestr(x.get("Repository")), Tag=safestr(x.get("Tag")),
                 ID=safestr(x.get("ID")), Size=safestr(x.get("Size")),
                 CreatedAt=safestr(x.get("CreatedAt"))) for x in parse_json_lines(raw, "images")]


def create_report(root):
    if not root.is_dir():
        raise RuntimeError("Family OS project directory does not exist: %s" % root)
    if not shutil.which("docker"):
        raise RuntimeError("Docker CLI not found in PATH")

    # Read all Docker metadata first. Avoid half-filled report directories on query failure.
    context = docker("context", "show").strip()
    version = docker("info", "--format", "{{.ServerVersion}}").strip()
    containers, mount_links, net_links = get_container_rows()
    compose, compose_warning = get_compose()
    volumes = get_volumes(mount_links)
    networks = get_networks(net_links)
    images = get_images()
    disk = docker("system", "df", "-v", optional=True)
    if disk is None:
        disk = "docker system df -v unavailable; other inventory succeeded\n"

    groups = defaultdict(list)
    for c in containers:
        if c["ComposeProject"]:
            groups[(c["ComposeProject"], c["ComposeFiles"])].append(c["Name"])
    source_groups = [dict(ComposeProject=k[0], ComposeFiles=k[1],
                          ContainerCount=len(v), Containers="; ".join(sorted(v)))
                     for k, v in sorted(groups.items())]
    stopped = [c for c in containers if c["State"] != "running"]
    unattached = [v for v in volumes if not v["ReferencedByExistingContainer"]]

    parent = root / "reports" / "docker-audit"
    parent.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = parent / stamp
    suffix = 1
    while dest.exists():
        dest = parent / (stamp + "-%02d" % suffix)
        suffix += 1
    dest.mkdir()

    csv_output(dest / "01-containers.csv",
               ["Name","ID","State","Health","RestartPolicy","Image","Ports","ComposeProject","ComposeService","ComposeFiles","Mounts","Networks"], containers)
    csv_output(dest / "02-compose-projects.csv", ["Name","Status","ConfigFiles"], compose)
    csv_output(dest / "03-compose-source-groups.csv", ["ComposeProject","ComposeFiles","ContainerCount","Containers"], source_groups)
    csv_output(dest / "04-volumes.csv", ["Name","Driver","ComposeProject","AttachedContainers","ReferencedByExistingContainer"], volumes)
    csv_output(dest / "05-networks.csv", ["Name","Driver","ComposeProject","AttachedContainers","ReferencedByExistingContainer"], networks)
    csv_output(dest / "06-images.csv", ["Repository","Tag","ID","Size","CreatedAt"], images)
    (dest / "07-docker-disk.txt").write_text(disk, encoding="utf-8")
    csv_output(dest / "08-nonrunning-containers.csv",
               ["Name","ID","State","Health","RestartPolicy","Image","ComposeProject","ComposeService"], stopped)
    csv_output(dest / "09-unattached-volumes-REVIEW-ONLY.csv",
               ["Name","Driver","ComposeProject","AttachedContainers","ReferencedByExistingContainer"], unattached)

    summary = [
        "Family OS Docker READ-ONLY inventory (Python v0.2.0)",
        "Collected: %s" % datetime.datetime.now().isoformat(timespec="seconds"),
        "Docker context: %s" % context,
        "Docker server version: %s" % version,
        "Containers: %d (running: %d, other: %d)" %
            (len(containers), len(containers) - len(stopped), len(stopped)),
        "Compose source groups: %d" % len(source_groups),
        "Volumes: %d (unattached to current containers: %d)" % (len(volumes), len(unattached)),
        "Networks: %d" % len(networks),
        "Image tags/entries: %d" % len(images),
        "Compose query: %s" % (compose_warning or "OK"),
        "",
        "SAFETY: No Docker start/stop/restart/remove/prune/compose up/down was issued.",
        "SAFETY: No env variables, credentials, full inspect JSON or Homarr backups are exported.",
        "SAFETY: Volume without existing-container reference does NOT mean safe to delete.",
        "SAFETY: Review PROD/DEV and Compose source paths before any future cleanup.",
        "Note: canvas-history PROD may use 2 source YAMLs under the same Compose project.",
    ]
    (dest / "00-SUMMARY.txt").write_text("\n".join(summary) + "\n", encoding="utf-8")

    archive = dest.with_suffix(".zip")
    with zipfile.ZipFile(str(archive), "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(dest.iterdir()):
            zf.write(str(path), arcname=path.name)
    print("READ-ONLY inventory completed")
    print("Directory: %s" % dest)
    print("ZIP: %s" % archive)
    print("Containers: %d; volumes: %d; networks: %d; images: %d" %
          (len(containers), len(volumes), len(networks), len(images)))
    print("No Docker resources were modified.")
    return str(archive)


def main():
    parser = argparse.ArgumentParser(description="Family OS Docker read-only inventory")
    parser.add_argument("--root", default=r"E:\01_Work\01_PersonalProjects\015-FamilyOS")
    args = parser.parse_args()
    try:
        create_report(Path(args.root))
    except (RuntimeError, OSError, subprocess.SubprocessError) as exc:
        print("AUDIT FAILED: %s" % exc, file=sys.stderr)
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
