#!/usr/bin/env python3
"""
Daily sync script for Academic Deadlines & Rankings (CCF 7th Edition ∪ Tsinghua TH-CPL 2019).

Uses Python 3 standard library only (zero external dependencies) so it runs fast
and reliably in GitHub Actions every day.

Outputs:
  - data/venues.json          Merged conferences + journals + acceptance rates + topic tags
  - calendars/all.ics         Subscribable iCloud/RFC5545 calendar for upcoming ranked venues
  - calendars/audio-ai.ics    Subscribable iCloud/RFC5545 calendar for Audio/Speech + Multimodal + AI A/B
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
CAL_DIR = ROOT / "calendars"

CCFDDL_INITIAL_URLS = [
    "https://ccfddl.com/conference/initial.json",
]
CCFDDL_ACC_URLS = [
    "https://ccfddl.com/conference/allacc.yml",
    "https://raw.githubusercontent.com/ccfddl/ccfddl.github.io/page/conference/allacc.yml",
]

RANK_ORDER = {"A": 3, "B": 2, "C": 1, "N": 0, "": 0, None: 0}

CCF_CATEGORY_TO_SUB = {
    "计算机体系结构/并行与分布计算/存储系统": "DS",
    "计算机网络": "NW",
    "网络与信息安全": "SC",
    "软件工程/系统软件/程序设计语言": "SE",
    "数据库/数据挖掘/内容检索": "DB",
    "计算机科学理论": "CT",
    "计算机图形学与多媒体": "CG",
    "人工智能": "AI",
    "人机交互与普适计算": "HI",
    "交叉/综合/新兴": "MX",
}

SUB_TO_LABEL = {
    "DS": "体系结构/并行/存储",
    "NW": "计算机网络",
    "SC": "网络与信息安全",
    "SE": "软件工程/系统软件",
    "DB": "数据库/数据挖掘/检索",
    "CT": "计算机科学理论",
    "CG": "图形学与多媒体",
    "AI": "人工智能",
    "HI": "人机交互与普适计算",
    "MX": "交叉/综合/新兴",
}

SUB_DEFAULT_TOPICS = {
    "DS": ["systems"],
    "NW": ["systems"],
    "SE": ["systems"],
    "SC": ["security"],
    "DB": ["dm"],
    "CT": ["theory"],
    "CG": ["multimedia"],
    "AI": ["ai"],
    "HI": ["hci"],
    "MX": ["theory"],
}


def fetch_text(urls: List[str], timeout: int = 20) -> Optional[str]:
    headers = {"User-Agent": "ccf-paper-deadline-sync/1.0"}
    for url in urls:
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            print(f"[warn] failed to fetch {url}: {exc}", file=sys.stderr)
    return None


def norm_key(text: str) -> str:
    if not text:
        return ""
    s = text.lower().strip()
    s = s.replace("&", " and ")
    s = re.sub(r"\bieee/acm\b|\bieee-acm\b", "ieee", s)
    s = re.sub(r"\btrans\.\b", "transactions", s)
    s = re.sub(r"\bproc\.\b", "proceedings", s)
    s = re.sub(r"\bconf\.\b", "conference", s)
    s = re.sub(r"\bintl\.?\b", "international", s)
    s = re.sub(r"\bsymp\.?\b", "symposium", s)
    s = re.sub(r"\bcomput\.?\b", "computing", s)
    s = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", s)
    return s


def norm_acronym(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (text or "").lower())


def clean_rank(val: Optional[str]) -> str:
    v = (val or "").strip().upper()
    return v if v in ("A", "B", "C") else "N"


def max_rank(r1: str, r2: str) -> str:
    return r1 if RANK_ORDER.get(r1, 0) >= RANK_ORDER.get(r2, 0) else r2


def parse_allacc_yml(yml_text: str) -> Dict[str, List[Dict[str, Any]]]:
    """Minimal dependency-free parser for ccfddl's allacc.yml."""
    result: Dict[str, List[Dict[str, Any]]] = {}
    cur_title: Optional[str] = None
    cur_entry: Optional[Dict[str, Any]] = None
    cur_rates: List[Dict[str, Any]] = []

    def flush():
        nonlocal cur_title, cur_entry, cur_rates
        if cur_entry and cur_title:
            cur_rates.append(cur_entry)
            cur_entry = None
        if cur_title and cur_rates:
            result[norm_acronym(cur_title)] = sorted(
                cur_rates, key=lambda x: x.get("year", 0), reverse=True
            )[:4]
        cur_title = None
        cur_rates = []

    for raw in yml_text.splitlines():
        line = raw.rstrip()
        if line.startswith("- title:"):
            flush()
            cur_title = line.split(":", 1)[1].strip().strip("'\"")
        elif line.startswith("  - year:"):
            if cur_entry:
                cur_rates.append(cur_entry)
            try:
                yr = int(line.split(":", 1)[1].strip())
            except ValueError:
                yr = 0
            cur_entry = {"year": yr}
        elif cur_entry is not None:
            m = re.match(r"^\s{4}(\w+):\s*(.*)$", line)
            if m:
                k, v = m.group(1), m.group(2).strip().strip("'\"")
                if k in ("submitted", "accepted"):
                    try:
                        cur_entry[k] = int(v)
                    except ValueError:
                        pass
                elif k == "rate":
                    try:
                        cur_entry[k] = round(float(v) * 100, 1)
                    except ValueError:
                        pass
                elif k == "str":
                    cur_entry["label"] = v
    flush()
    return result


def parse_timezone_offset(tz_str: Optional[str]) -> dt.timezone:
    """Convert ccfddl timezone strings (AoE, UTC-12..UTC+12, PT) into fixed UTC offset."""
    s = (tz_str or "AoE").strip().upper()
    if s == "AOE":
        return dt.timezone(dt.timedelta(hours=-12))
    if s in ("PT", "PST", "PDT"):
        return dt.timezone(dt.timedelta(hours=-8))
    if s in ("ET", "EST", "EDT"):
        return dt.timezone(dt.timedelta(hours=-5))
    if s in ("CET", "CEST"):
        return dt.timezone(dt.timedelta(hours=1))
    m = re.match(r"^UTC([+-])(\d{1,2})(?::?(\d{2}))?$", s)
    if m:
        sign = 1 if m.group(1) == "+" else -1
        hours = int(m.group(2))
        mins = int(m.group(3) or 0)
        return dt.timezone(dt.timedelta(hours=sign * hours, minutes=sign * mins))
    return dt.timezone(dt.timedelta(hours=-12))


def parse_deadline_utc(date_str: Optional[str], tz_str: Optional[str]) -> Optional[dt.datetime]:
    if not date_str or date_str.strip().upper() == "TBD":
        return None
    s = date_str.strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            naive = dt.datetime.strptime(s, fmt)
            if fmt == "%Y-%m-%d":
                naive = naive.replace(hour=23, minute=59, second=59)
            tz = parse_timezone_offset(tz_str)
            return naive.replace(tzinfo=tz).astimezone(dt.timezone.utc)
        except ValueError:
            continue
    return None


def infer_topics(title: str, full: str, sub: str) -> List[str]:
    text = f"{title} {full}".lower()
    topics: List[str] = []

    if re.search(r"\b(speech|audio|acoustic|sound|music|spoken|phonetic|hearing|voice)\b", text):
        topics.append("audio")
    if re.search(r"\b(multimodal|multimedia|cross-modal|vision-language|audiovisual)\b", text):
        topics.append("multimodal")
        if "audio" not in topics:
            topics.append("audio")
    if re.search(r"\b(natural language|computational linguistics|language model|nlp|text|dialogue|speech)\b", text):
        topics.append("nlp")
    if re.search(r"\b(computer vision|vision|visual|image processing|3d vision|pattern recognition|biometrics)\b", text):
        topics.append("cv")
    if re.search(r"\b(machine learning|neural|learning representations|learning theory|statistical|deep learning|data mining|probabilistic)\b", text):
        topics.append("ml")
    if re.search(r"\b(artificial intelligence|intelligent|autonomous|robot|agent|reasoning|knowledge)\b", text):
        topics.append("ai")
    if re.search(r"\b(graphics|multimedia|visualization|rendering|geometry|animation|signal processing|compression)\b", text):
        topics.append("multimedia")
    if re.search(r"\b(database|data mining|information retrieval|knowledge discovery|web|data engineering|search)\b", text):
        topics.append("dm")
    if re.search(r"\b(security|privacy|crypt|forensics|dependable|trust)\b", text):
        topics.append("security")
    if re.search(r"\b(human|interaction|ubiquitous|pervasive|mobile|wearable|cscw|accessibility)\b", text):
        topics.append("hci")

    if not topics:
        topics = list(SUB_DEFAULT_TOPICS.get(sub, ["theory"]))

    # Ensure primary category fallback for non-AI/CG areas
    if sub in ("DS", "NW", "SE") and "systems" not in topics:
        topics.append("systems")
    elif sub == "SC" and "security" not in topics:
        topics.append("security")
    elif sub == "DB" and "dm" not in topics:
        topics.append("dm")
    elif sub == "HI" and "hci" not in topics:
        topics.append("hci")
    elif sub == "CT" and "theory" not in topics:
        topics.append("theory")

    # Preserve order, deduplicate
    seen = set()
    ordered = []
    for t in topics:
        if t not in seen:
            seen.add(t)
            ordered.append(t)
    return ordered


def select_best_edition(
    confs: List[Dict[str, Any]], now_utc: dt.datetime
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]], Optional[dt.datetime]]:
    """
    Pick the most actionable conference edition + timeline round:
      1. Earliest upcoming deadline (in the future)
      2. Else latest edition with TBD deadline (for upcoming/current year)
      3. Else most recent past edition
    """
    if not confs:
        return None, None, None

    upcoming: List[Tuple[dt.datetime, Dict[str, Any], Dict[str, Any]]] = []
    tbd_editions: List[Tuple[int, Dict[str, Any], Dict[str, Any]]] = []
    past: List[Tuple[dt.datetime, Dict[str, Any], Dict[str, Any]]] = []

    for ed in confs:
        tz = ed.get("timezone") or "AoE"
        timeline = ed.get("timeline") or []
        for slot in timeline:
            ddl_utc = parse_deadline_utc(slot.get("deadline"), tz)
            if ddl_utc is None:
                tbd_editions.append((int(ed.get("year") or 0), ed, slot))
            elif ddl_utc >= now_utc:
                upcoming.append((ddl_utc, ed, slot))
            else:
                past.append((ddl_utc, ed, slot))

    if upcoming:
        upcoming.sort(key=lambda x: x[0])
        ddl_utc, ed, slot = upcoming[0]
        return ed, slot, ddl_utc

    if tbd_editions:
        tbd_editions.sort(key=lambda x: x[0], reverse=True)
        _, ed, slot = tbd_editions[0]
        return ed, slot, None

    if past:
        past.sort(key=lambda x: x[0], reverse=True)
        ddl_utc, ed, slot = past[0]
        return ed, slot, ddl_utc

    latest = sorted(confs, key=lambda x: int(x.get("year") or 0), reverse=True)[0]
    return latest, None, None


def build_data() -> Dict[str, Any]:
    now_utc = dt.datetime.now(dt.timezone.utc)

    ccf_rows = json.loads((DATA_DIR / "ccf_7th_2026.json").read_text(encoding="utf-8"))
    thcpl_rows = json.loads((DATA_DIR / "thcpl_2019.json").read_text(encoding="utf-8"))
    custom = json.loads((DATA_DIR / "custom_venues.json").read_text(encoding="utf-8"))

    conf_overrides: Dict[str, Dict[str, Any]] = custom.get("conference_overrides", {})
    conf_overrides_norm = {norm_acronym(k): v for k, v in conf_overrides.items()}
    journal_overrides: Dict[str, Dict[str, Any]] = custom.get("journal_overrides", {})
    journal_overrides_norm = {norm_key(k): v for k, v in journal_overrides.items()}

    # Index CCF 7th edition conferences & journals
    ccf_conf_by_acr: Dict[str, Dict[str, Any]] = {}
    ccf_conf_by_dblp: Dict[str, Dict[str, Any]] = {}
    ccf_conf_by_full: Dict[str, Dict[str, Any]] = {}
    ccf_journals: List[Dict[str, Any]] = []

    for r in ccf_rows:
        if r.get("type") == "会议":
            if r.get("name"):
                ccf_conf_by_acr[norm_acronym(r["name"])] = r
            if r.get("dblp"):
                ccf_conf_by_dblp[r["dblp"].lower().strip()] = r
            if r.get("full"):
                ccf_conf_by_full[norm_key(r["full"])] = r
        elif r.get("type") == "期刊":
            ccf_journals.append(r)

    # Index TH-CPL 2019 conferences & journals
    th_conf_by_acr: Dict[str, Dict[str, Any]] = {}
    th_conf_by_full: Dict[str, Dict[str, Any]] = {}
    th_journals: List[Dict[str, Any]] = []

    for r in thcpl_rows:
        if r.get("type") == "conference":
            if r.get("name"):
                th_conf_by_acr[norm_acronym(r["name"])] = r
            if r.get("full"):
                th_conf_by_full[norm_key(r["full"])] = r
        elif r.get("type") == "journal":
            th_journals.append(r)

    # Fetch live ccfddl data
    raw_initial = fetch_text(CCFDDL_INITIAL_URLS)
    if raw_initial:
        ccfddl_confs = json.loads(raw_initial).get("conferences", [])
        print(f"[info] fetched {len(ccfddl_confs)} conferences from ccfddl")
    else:
        existing_path = DATA_DIR / "venues.json"
        if existing_path.exists():
            print("[warn] using cached conferences from existing data/venues.json", file=sys.stderr)
            cached = json.loads(existing_path.read_text(encoding="utf-8"))
            ccfddl_confs = cached.get("_raw_ccfddl", [])
        else:
            ccfddl_confs = []

    raw_acc = fetch_text(CCFDDL_ACC_URLS)
    acc_map = parse_allacc_yml(raw_acc) if raw_acc else {}
    print(f"[info] parsed acceptance rates for {len(acc_map)} conferences")

    # Build unified conferences list
    conferences: List[Dict[str, Any]] = []
    seen_conf_ids = set()

    def process_conference(item: Dict[str, Any], is_custom: bool = False) -> Dict[str, Any]:
        title = item.get("title", "").strip()
        desc = item.get("description", "").strip()
        sub = (item.get("sub") or "MX").strip().upper()
        dblp = (item.get("dblp") or "").strip()
        raw_rank = item.get("rank") or {}

        acr = norm_acronym(title)
        full_k = norm_key(desc)
        ov = conf_overrides.get(title) or conf_overrides_norm.get(acr) or {}

        # Reconcile CCF 7th edition
        ccf_match = (
            ccf_conf_by_dblp.get(dblp.lower())
            or ccf_conf_by_acr.get(acr)
            or ccf_conf_by_full.get(full_k)
        )
        ccf_rank = clean_rank(
            ov.get("ccf")
            or (ccf_match.get("level") if ccf_match else None)
            or raw_rank.get("ccf")
        )

        # Reconcile TH-CPL 2019
        th_match = th_conf_by_acr.get(acr) or th_conf_by_full.get(full_k)
        if "thcpl" in ov:
            th_rank = clean_rank(ov["thcpl"])
        elif th_match:
            th_rank = clean_rank(th_match.get("level"))
        else:
            th_rank = clean_rank(raw_rank.get("thcpl"))

        core_rank = (raw_rank.get("core") or "N").strip()
        combined_rank = max_rank(ccf_rank, th_rank)

        confs_list = item.get("confs") or []
        best_ed, best_slot, ddl_utc = select_best_edition(confs_list, now_utc)

        tz_str = (best_ed.get("timezone") if best_ed else None) or "AoE"
        abs_utc = (
            parse_deadline_utc(best_slot.get("abstract_deadline"), tz_str)
            if best_slot
            else None
        )
        reb_utc = (
            parse_deadline_utc(best_slot.get("rebuttal_deadline"), tz_str)
            if best_slot
            else None
        )
        dec_utc = (
            parse_deadline_utc(best_slot.get("decision_deadline"), tz_str)
            if best_slot
            else None
        )

        # Build clean multi-round timeline for latest edition
        rounds = []
        if best_ed:
            for slot in best_ed.get("timeline") or []:
                s_utc = parse_deadline_utc(slot.get("deadline"), tz_str)
                a_utc = parse_deadline_utc(slot.get("abstract_deadline"), tz_str)
                rounds.append(
                    {
                        "deadline_raw": slot.get("deadline") or "TBD",
                        "deadline_utc": s_utc.isoformat() if s_utc else None,
                        "abstract_utc": a_utc.isoformat() if a_utc else None,
                        "comment": slot.get("comment") or "",
                    }
                )

        topics = ov.get("topics") or item.get("topics") or infer_topics(title, desc, sub)
        cid = item.get("id") or f"conf-{sub.lower()}-{acr}"
        acc_rates = acc_map.get(acr, [])

        status = "tbd"
        if ddl_utc is not None:
            status = "upcoming" if ddl_utc >= now_utc else "passed"

        return {
            "id": cid,
            "kind": "conference",
            "title": title,
            "full": desc,
            "sub": sub,
            "sub_label": SUB_TO_LABEL.get(sub, sub),
            "topics": topics,
            "is_audio_core": bool(ov.get("is_audio_core") or item.get("is_audio_core")),
            "is_arr": bool(ov.get("is_arr")),
            "rank": {
                "combined": combined_rank,
                "ccf": ccf_rank,
                "thcpl": th_rank,
                "core": core_rank if core_rank != "N" else "",
            },
            "boosted_by": (
                "thcpl"
                if RANK_ORDER[th_rank] > RANK_ORDER[ccf_rank]
                else ("ccf" if RANK_ORDER[ccf_rank] > RANK_ORDER[th_rank] else "")
            ),
            "note": ov.get("note") or item.get("note") or "",
            "year": best_ed.get("year") if best_ed else None,
            "link": (best_ed.get("link") if best_ed else "") or "",
            "dblp": f"https://dblp.org/db/conf/{dblp}/" if dblp else "",
            "date": (best_ed.get("date") if best_ed else "") or "",
            "place": (best_ed.get("place") if best_ed else "") or "",
            "timezone": tz_str,
            "deadline_raw": (best_slot.get("deadline") if best_slot else "TBD") or "TBD",
            "deadline_utc": ddl_utc.isoformat() if ddl_utc else None,
            "abstract_utc": abs_utc.isoformat() if abs_utc else None,
            "rebuttal_utc": reb_utc.isoformat() if reb_utc else None,
            "decision_utc": dec_utc.isoformat() if dec_utc else None,
            "round_comment": (best_slot.get("comment") if best_slot else "") or "",
            "rounds": rounds,
            "status": status,
            "accept_rates": acc_rates,
            "source": "custom" if is_custom else "ccfddl",
        }

    for item in ccfddl_confs:
        rec = process_conference(item, is_custom=False)
        if rec["rank"]["combined"] == "N":
            continue
        if rec["id"] not in seen_conf_ids:
            seen_conf_ids.add(rec["id"])
            conferences.append(rec)

    existing_acrs = {norm_acronym(c["title"]) for c in conferences}
    for extra in custom.get("extra_conferences", []):
        if norm_acronym(extra["title"]) not in existing_acrs:
            rec = process_conference(extra, is_custom=True)
            conferences.append(rec)
            existing_acrs.add(norm_acronym(extra["title"]))

    # Sort conferences: upcoming soonest first, then TBD by rank, then passed by rank & most recent
    def conf_sort_key(c: Dict[str, Any]):
        if c["status"] == "upcoming" and c["deadline_utc"]:
            return (0, c["deadline_utc"], -RANK_ORDER[c["rank"]["combined"]], c["title"])
        if c["status"] == "tbd":
            return (1, "", -RANK_ORDER[c["rank"]["combined"]], c["title"])
        # For passed conferences, sort by combined rank descending, then acronym
        return (2, "", -RANK_ORDER[c["rank"]["combined"]], c["title"])

    conferences.sort(key=conf_sort_key)

    # Build unified journals list (CCF 7th edition ∪ TH-CPL 2019 + extra audio journals)
    journals_by_key: Dict[str, Dict[str, Any]] = {}
    journal_acr_index: Dict[str, str] = {}
    journal_full_index: Dict[str, str] = {}

    for r in ccf_journals:
        name = (r.get("name") or "").strip()
        full = (r.get("full") or "").strip()
        sub = CCF_CATEGORY_TO_SUB.get(r.get("category", ""), "MX")
        fk = norm_key(full)
        ak = norm_acronym(name)
        key = fk or ak
        if not key:
            continue

        if key in journals_by_key:
            # Journal listed in two CCF categories (e.g. TOMM in CG and NW) — keep highest level
            existing = journals_by_key[key]
            existing["rank"]["ccf"] = max_rank(existing["rank"]["ccf"], clean_rank(r.get("level")))
            continue

        ov = (
            journal_overrides.get(name)
            or journal_overrides.get(full.upper())
            or journal_overrides_norm.get(ak)
            or journal_overrides_norm.get(fk)
            or {}
        )
        ccf_r = clean_rank(ov.get("ccf") or r.get("level"))
        topics = ov.get("topics") or infer_topics(name, full, sub)

        jid = f"journal-{ak or hashlib.md5(fk.encode()).hexdigest()[:8]}"
        entry = {
            "id": jid,
            "kind": "journal",
            "title": name or full,
            "full": full,
            "sub": sub,
            "sub_label": SUB_TO_LABEL.get(sub, sub),
            "topics": topics,
            "is_audio_core": bool(ov.get("is_audio_core")),
            "publisher": (r.get("publisher") or "").strip(),
            "link": (r.get("url") or "").strip(),
            "jif": str(r.get("jif") or "").strip(),
            "quartile": str(r.get("quartile") or "").strip(),
            "cas": r.get("cas") or None,
            "rank": {
                "combined": ccf_r,
                "ccf": ccf_r,
                "thcpl": clean_rank(ov.get("thcpl")) if "thcpl" in ov else "N",
            },
            "note": ov.get("note") or "",
        }
        journals_by_key[key] = entry
        if ak:
            journal_acr_index[ak] = key
        if fk:
            journal_full_index[fk] = key

    # Merge TH-CPL 2019 journals
    for r in th_journals:
        name = (r.get("name") or "").strip()
        full = (r.get("full") or "").strip()
        sub = (r.get("category") or "MX").strip().upper()
        th_r = clean_rank(r.get("level"))
        fk = norm_key(full)
        ak = norm_acronym(name)

        matched_key = None
        if fk and fk in journal_full_index:
            matched_key = journal_full_index[fk]
        elif ak and ak in journal_acr_index:
            # Verify acronym match isn't colliding on a tiny generic string
            cand = journals_by_key[journal_acr_index[ak]]
            if len(ak) >= 3 or cand["sub"] == sub:
                matched_key = journal_acr_index[ak]

        if matched_key:
            existing = journals_by_key[matched_key]
            existing["rank"]["thcpl"] = max_rank(existing["rank"]["thcpl"], th_r)
        else:
            ov = (
                journal_overrides.get(name)
                or journal_overrides.get(full.upper())
                or journal_overrides_norm.get(ak)
                or journal_overrides_norm.get(fk)
                or {}
            )
            topics = ov.get("topics") or infer_topics(name, full, sub)
            key = fk or ak
            if not key:
                continue
            jid = f"journal-th-{ak or hashlib.md5(key.encode()).hexdigest()[:8]}"
            entry = {
                "id": jid,
                "kind": "journal",
                "title": name or full,
                "full": full,
                "sub": sub,
                "sub_label": SUB_TO_LABEL.get(sub, sub),
                "topics": topics,
                "is_audio_core": bool(ov.get("is_audio_core")),
                "publisher": "",
                "link": "",
                "jif": "",
                "quartile": "",
                "cas": None,
                "rank": {
                    "combined": th_r,
                    "ccf": "N",
                    "thcpl": th_r,
                },
                "note": ov.get("note") or ("清华 2019 推荐中文期刊" if re.search(r"[\u4e00-\u9fff]", full) else "仅清华 2019 收录"),
            }
            journals_by_key[key] = entry
            if ak:
                journal_acr_index[ak] = key
            if fk:
                journal_full_index[fk] = key

    # Add extra custom journals (e.g., IEEE SPL, IEEE JSTSP)
    for ej in custom.get("extra_journals", []):
        fk = norm_key(ej.get("full", ""))
        if fk and fk not in journal_full_index:
            ccf_r = clean_rank(ej.get("rank", {}).get("ccf"))
            th_r = clean_rank(ej.get("rank", {}).get("thcpl"))
            sub = ej.get("category", "CG")
            journals_by_key[fk] = {
                "id": ej["id"],
                "kind": "journal",
                "title": ej["title"],
                "full": ej["full"],
                "sub": sub,
                "sub_label": SUB_TO_LABEL.get(sub, sub),
                "topics": ej.get("topics", ["audio"]),
                "is_audio_core": bool(ej.get("is_audio_core")),
                "publisher": ej.get("publisher", ""),
                "link": ej.get("url", ""),
                "jif": str(ej.get("jif") or ""),
                "quartile": str(ej.get("quartile") or ""),
                "cas": ej.get("cas"),
                "rank": {
                    "combined": max_rank(ccf_r, th_r),
                    "ccf": ccf_r,
                    "thcpl": th_r,
                },
                "note": ej.get("note", ""),
            }

    journals = list(journals_by_key.values())
    for j in journals:
        ccf_r = j["rank"]["ccf"]
        th_r = j["rank"]["thcpl"]
        j["rank"]["combined"] = max_rank(ccf_r, th_r)
        j["boosted_by"] = (
            "thcpl"
            if RANK_ORDER[th_r] > RANK_ORDER[ccf_r]
            else ("ccf" if RANK_ORDER[ccf_r] > RANK_ORDER[th_r] else "")
        )

    journals.sort(
        key=lambda j: (
            -RANK_ORDER[j["rank"]["combined"]],
            0 if j["is_audio_core"] else 1,
            -RANK_ORDER[j["rank"]["thcpl"]],
            -RANK_ORDER[j["rank"]["ccf"]],
            j["title"].lower(),
        )
    )

    payload = {
        "meta": {
            "generated_at": now_utc.isoformat(),
            "ccf_edition": "CCF 第七版 (2026.03)",
            "thcpl_edition": "清华 TH-CPL (2019.08)",
            "conference_count": len(conferences),
            "journal_count": len(journals),
            "upcoming_count": sum(1 for c in conferences if c["status"] == "upcoming"),
        },
        "topics": custom.get("topic_definitions", []),
        "conferences": conferences,
        "journals": journals,
    }

    (DATA_DIR / "venues.json").write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(
        f"[ok] wrote data/venues.json ({len(conferences)} conferences, "
        f"{payload['meta']['upcoming_count']} upcoming, {len(journals)} journals)"
    )
    return payload


def ics_escape(text: str) -> str:
    return (
        (text or "")
        .replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\r\n", "\\n")
        .replace("\n", "\\n")
    )


def fold_ics_line(line: str) -> str:
    """RFC 5545 line folding (<= 75 octets per line)."""
    encoded = line.encode("utf-8")
    if len(encoded) <= 75:
        return line
    out = []
    cur = ""
    limit = 75
    for ch in line:
        ch_len = len(ch.encode("utf-8"))
        if len(cur.encode("utf-8")) + ch_len > limit:
            out.append(cur)
            cur = " " + ch
            limit = 75
        else:
            cur += ch
    if cur:
        out.append(cur)
    return "\r\n".join(out)


def fmt_ics_utc(iso_str: str) -> str:
    d = dt.datetime.fromisoformat(iso_str).astimezone(dt.timezone.utc)
    return d.strftime("%Y%m%dT%H%M%SZ")


def write_ics(path: Path, cal_name: str, conferences: List[Dict[str, Any]], now_utc: dt.datetime) -> int:
    stamp = now_utc.strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//CCF-THCPL Academic Deadlines//CN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        f"X-WR-CALNAME:{ics_escape(cal_name)}",
        "X-WR-TIMEZONE:Asia/Shanghai",
        "REFRESH-INTERVAL;VALUE=DURATION:PT12H",
        "X-PUBLISHED-TTL:PT12H",
    ]

    event_count = 0
    for c in conferences:
        if c["status"] != "upcoming" or not c.get("deadline_utc"):
            continue
        ddl_dt = dt.datetime.fromisoformat(c["deadline_utc"]).astimezone(dt.timezone.utc)
        start_dt = ddl_dt - dt.timedelta(hours=1)
        rank_c = c["rank"]["combined"]
        rank_tag = f"[{rank_c}]" if rank_c != "N" else "[专会]"
        yr = c.get("year") or ""
        summary = f"{rank_tag} {c['title']} {yr} 截稿".strip()

        desc_parts = [
            c["full"],
            f"综合评级: {rank_c if rank_c != 'N' else '无'} (CCF第七版: {c['rank']['ccf']} / 清华2019: {c['rank']['thcpl']})",
        ]
        if c.get("round_comment"):
            desc_parts.append(f"轮次说明: {c['round_comment']}")
        if c.get("note"):
            desc_parts.append(f"备注: {c['note']}")
        if c.get("date"):
            desc_parts.append(f"会议日期: {c['date']}")
        if c.get("place"):
            desc_parts.append(f"地点: {c['place']}")
        if c.get("link"):
            desc_parts.append(f"官网: {c['link']}")

        uid = f"{c['id']}-{yr}-ddl@ccf-thcpl-deadlines"
        lines.extend(
            [
                "BEGIN:VEVENT",
                f"UID:{uid}",
                f"DTSTAMP:{stamp}",
                f"DTSTART:{start_dt.strftime('%Y%m%dT%H%M%SZ')}",
                f"DTEND:{ddl_dt.strftime('%Y%m%dT%H%M%SZ')}",
                f"SUMMARY:{ics_escape(summary)}",
                f"DESCRIPTION:{ics_escape(chr(10).join(desc_parts))}",
                f"LOCATION:{ics_escape(c.get('place') or '')}",
                *( [f"URL:{c['link']}"] if c.get("link") else [] ),
                "BEGIN:VALARM",
                "ACTION:DISPLAY",
                f"DESCRIPTION:{ics_escape(c['title'])} 距离截稿还有 7 天",
                "TRIGGER:-P7D",
                "END:VALARM",
                "BEGIN:VALARM",
                "ACTION:DISPLAY",
                f"DESCRIPTION:{ics_escape(c['title'])} 明天截稿！",
                "TRIGGER:-P1D",
                "END:VALARM",
                "END:VEVENT",
            ]
        )
        event_count += 1

        # Also add Abstract deadline if upcoming and distinct
        if c.get("abstract_utc"):
            abs_dt = dt.datetime.fromisoformat(c["abstract_utc"]).astimezone(dt.timezone.utc)
            if abs_dt >= now_utc and abs((ddl_dt - abs_dt).total_seconds()) > 3600:
                abs_start = abs_dt - dt.timedelta(hours=1)
                abs_summary = f"{rank_tag} {c['title']} {yr} 摘要截止 (Abstract)".strip()
                lines.extend(
                    [
                        "BEGIN:VEVENT",
                        f"UID:{c['id']}-{yr}-abs@ccf-thcpl-deadlines",
                        f"DTSTAMP:{stamp}",
                        f"DTSTART:{abs_start.strftime('%Y%m%dT%H%M%SZ')}",
                        f"DTEND:{abs_dt.strftime('%Y%m%dT%H%M%SZ')}",
                        f"SUMMARY:{ics_escape(abs_summary)}",
                        f"DESCRIPTION:{ics_escape(chr(10).join(desc_parts))}",
                        *( [f"URL:{c['link']}"] if c.get("link") else [] ),
                        "BEGIN:VALARM",
                        "ACTION:DISPLAY",
                        f"DESCRIPTION:{ics_escape(c['title'])} 摘要截稿前 2 天提醒",
                        "TRIGGER:-P2D",
                        "END:VALARM",
                        "END:VEVENT",
                    ]
                )
                event_count += 1

    lines.append("END:VCALENDAR")
    content = "\r\n".join(fold_ics_line(l) for l in lines) + "\r\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return event_count


def main() -> None:
    payload = build_data()
    now_utc = dt.datetime.now(dt.timezone.utc)
    confs = payload["conferences"]

    n_all = write_ics(
        CAL_DIR / "all.ics",
        "学术会议截稿 (CCF第七版∪清华2019)",
        [c for c in confs if c["rank"]["combined"] in ("A", "B", "C") or c["is_audio_core"]],
        now_utc,
    )
    n_audio = write_ics(
        CAL_DIR / "audio-ai.ics",
        "音频/多模态/AI 会议截稿 (CCF∪清华)",
        [
            c
            for c in confs
            if ("audio" in c["topics"] or "multimodal" in c["topics"])
            and (c["rank"]["combined"] in ("A", "B") or c["is_audio_core"])
        ],
        now_utc,
    )
    print(f"[ok] wrote calendars/all.ics ({n_all} events) & calendars/audio-ai.ics ({n_audio} events)")


if __name__ == "__main__":
    main()
