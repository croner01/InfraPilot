"""抓包文件解析（纯 Python，不依赖 tshark / scapy）。

支持 classic pcap 与 pcapng，产出运维排查真正用得到的统计：
包与字节总量、时间跨度、链路层、L3/L4 协议分布、Top 会话（按字节）、
Top 目标端口、TCP 标志计数，以及若干可判读的异常信号。

刻意不做的事：应用层载荷解析（HTTP 请求行 / DNS 查询名）需要逐流重组，
成本远超收益；需要看具体报文时，让用户用 tshark 导出文本再上传更快。

解析规模有上限：单文件最多看 `MAX_PACKETS` 个包，超出只统计前段并在结果里标注，
避免一个 500MB 的抓包把 Web 进程卡住。
"""

from __future__ import annotations

import socket
import struct
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

MAX_PACKETS = 500_000
_MAX_FLOWS = 100_000
_TOP_N = 10

LINKTYPE_NULL = 0
LINKTYPE_ETHERNET = 1
LINKTYPE_RAW = 101
LINKTYPE_LINUX_SLL = 113
LINKTYPE_IPV4 = 228
LINKTYPE_IPV6 = 229

_LINKTYPE_NAMES = {
    LINKTYPE_NULL: "NULL/Loopback",
    LINKTYPE_ETHERNET: "Ethernet",
    LINKTYPE_RAW: "Raw IP",
    LINKTYPE_LINUX_SLL: "Linux cooked",
    LINKTYPE_IPV4: "Raw IPv4",
    LINKTYPE_IPV6: "Raw IPv6",
}

_PROTO_NAMES = {1: "ICMP", 2: "IGMP", 6: "TCP", 17: "UDP", 41: "IPv6", 47: "GRE", 50: "ESP", 58: "ICMPv6"}


class CaptureError(ValueError):
    """不是可识别的抓包格式 / 文件损坏。"""


def _proto_name(num: int) -> str:
    return _PROTO_NAMES.get(num, f"IP({num})")


def _fmt_bytes(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} GB"


def _iso(ts: float) -> str:
    try:
        return datetime.fromtimestamp(ts, tz=timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")
    except (OverflowError, OSError, ValueError):
        return "-"


# --------------------------------------------------------------------------
# 读包
# --------------------------------------------------------------------------


def _iter_pcap(f, endian: str, nano: bool, linktype: int, limit: int) -> Iterator[tuple[float, int, bytes, int]]:
    read = 0
    while read < limit:
        head = f.read(16)
        if len(head) < 16:
            return
        ts_sec, ts_frac, incl, orig = struct.unpack(endian + "IIII", head)
        if incl > 64 * 1024 * 1024:  # 明显坏头，避免一次 read 吃掉内存
            return
        data = f.read(incl)
        if len(data) < incl:
            return
        ts = ts_sec + ts_frac / (1e9 if nano else 1e6)
        yield ts, orig or incl, data, linktype
        read += 1


def _ts_exponent(body: bytes, endian: str) -> int:
    """从 IDB 的选项里读 if_tsresol（code=9），拿不到按微秒。"""
    offset = 8
    while offset + 4 <= len(body):
        code, length = struct.unpack_from(endian + "HH", body, offset)
        offset += 4
        if code == 0:  # opt_endofopt
            break
        value = body[offset : offset + length]
        offset += length + ((4 - length % 4) % 4)
        if code == 9 and value:
            raw = value[0]
            return raw & 0x7F if not raw & 0x80 else 6
    return 6


def _iter_pcapng(f, limit: int) -> Iterator[tuple[float, int, bytes, int]]:
    endian = "<"
    interfaces: list[dict[str, Any]] = []
    read = 0
    while read < limit:
        head = f.read(8)
        if len(head) < 8:
            return
        if head[:4] == b"\x0a\x0d\x0d\x0a":  # SHB：先用 byte-order magic 判端序
            magic = f.read(4)
            if len(magic) < 4:
                return
            endian = ">" if magic == b"\x1a\x2b\x3c\x4d" else "<"
            total = struct.unpack_from(endian + "I", head, 4)[0]
            rest = total - 12
            if rest < 0:
                return
            f.seek(rest, 1)
            interfaces = []
            continue
        total = struct.unpack_from(endian + "I", head, 4)[0]
        if total < 12 or total > 64 * 1024 * 1024:
            return
        body = f.read(total - 12)
        tail = f.read(4)
        if len(body) < total - 12 or len(tail) < 4:
            return
        btype = struct.unpack_from(endian + "I", head, 0)[0]

        if btype == 1:  # Interface Description Block
            linktype = struct.unpack_from(endian + "H", body, 0)[0]
            interfaces.append({"linktype": linktype, "exp": _ts_exponent(body, endian)})
            continue
        if btype == 6:  # Enhanced Packet Block
            iface, high, low, caplen, origlen = struct.unpack_from(endian + "IIIII", body, 0)
            data = body[20 : 20 + caplen]
            meta = interfaces[iface] if iface < len(interfaces) else {"linktype": LINKTYPE_ETHERNET, "exp": 6}
            ts = ((high << 32) | low) / (10 ** meta["exp"])
            yield ts, origlen, data, meta["linktype"]
            read += 1
            continue
        if btype == 3:  # Simple Packet Block
            origlen = struct.unpack_from(endian + "I", body, 0)[0]
            linktype = interfaces[0]["linktype"] if interfaces else LINKTYPE_ETHERNET
            yield 0.0, origlen, body[4:], linktype
            read += 1


# --------------------------------------------------------------------------
# 解包
# --------------------------------------------------------------------------


def _l4_tcp(data: bytes, off: int, src: str, dst: str, size: int) -> Optional[dict[str, Any]]:
    if len(data) < off + 20:
        return None
    sport, dport = struct.unpack_from("!HH", data, off)
    flags = data[off + 13]
    return {
        "proto": "TCP",
        "src": src,
        "dst": dst,
        "sport": sport,
        "dport": dport,
        "size": size,
        "tcp": {
            "syn": bool(flags & 0x02),
            "ack": bool(flags & 0x10),
            "rst": bool(flags & 0x04),
            "fin": bool(flags & 0x01),
        },
    }


def _l4_udp(data: bytes, off: int, src: str, dst: str, size: int) -> Optional[dict[str, Any]]:
    if len(data) < off + 8:
        return None
    sport, dport = struct.unpack_from("!HH", data, off)
    return {"proto": "UDP", "src": src, "dst": dst, "sport": sport, "dport": dport, "size": size}


def _decode_ipv4(data: bytes, off: int, size: int) -> Optional[dict[str, Any]]:
    if len(data) < off + 20:
        return None
    ihl = (data[off] & 0x0F) * 4
    if ihl < 20:
        return None
    proto = data[off + 9]
    src = socket.inet_ntoa(data[off + 12 : off + 16])
    dst = socket.inet_ntoa(data[off + 16 : off + 20])
    frag = struct.unpack_from("!H", data, off + 6)[0] & 0x1FFF
    l4 = off + ihl
    if frag:  # 非首片没有 L4 头
        return {"proto": _proto_name(proto), "src": src, "dst": dst, "sport": 0, "dport": 0, "size": size}
    if proto == 6:
        return _l4_tcp(data, l4, src, dst, size)
    if proto == 17:
        return _l4_udp(data, l4, src, dst, size)
    return {"proto": _proto_name(proto), "src": src, "dst": dst, "sport": 0, "dport": 0, "size": size}


def _decode_ipv6(data: bytes, off: int, size: int) -> Optional[dict[str, Any]]:
    if len(data) < off + 40:
        return None
    nxt = data[off + 6]
    src = socket.inet_ntop(socket.AF_INET6, data[off + 8 : off + 24])
    dst = socket.inet_ntop(socket.AF_INET6, data[off + 24 : off + 40])
    l4 = off + 40
    hops = 0
    while nxt in (0, 43, 44, 60) and hops < 4:  # 扩展头逐跳后移
        if len(data) < l4 + 8:
            break
        nxt, hlen = data[l4], (data[l4 + 1] + 1) * 8
        l4 += hlen
        hops += 1
    if nxt == 6:
        return _l4_tcp(data, l4, src, dst, size)
    if nxt == 17:
        return _l4_udp(data, l4, src, dst, size)
    return {"proto": _proto_name(nxt), "src": src, "dst": dst, "sport": 0, "dport": 0, "size": size}


def _decode(data: bytes, linktype: int, size: int) -> Optional[dict[str, Any]]:
    if linktype == LINKTYPE_ETHERNET:
        if len(data) < 14:
            return None
        ethertype = struct.unpack_from("!H", data, 12)[0]
        off = 14
        while ethertype in (0x8100, 0x88A8) and len(data) >= off + 4:
            ethertype = struct.unpack_from("!H", data, off + 2)[0]
            off += 4
        if ethertype == 0x0800:
            return _decode_ipv4(data, off, size)
        if ethertype == 0x86DD:
            return _decode_ipv6(data, off, size)
        if ethertype == 0x0806:
            return {"proto": "ARP", "src": "", "dst": "", "sport": 0, "dport": 0, "size": size}
        return {"proto": f"ETH(0x{ethertype:04x})", "src": "", "dst": "", "sport": 0, "dport": 0, "size": size}

    if linktype in (LINKTYPE_RAW, 12, LINKTYPE_IPV4, LINKTYPE_IPV6):
        if not data:
            return None
        version = data[0] >> 4
        if version == 4:
            return _decode_ipv4(data, 0, size)
        if version == 6:
            return _decode_ipv6(data, 0, size)
        return None

    if linktype == LINKTYPE_LINUX_SLL:
        if len(data) < 16:
            return None
        ethertype = struct.unpack_from("!H", data, 14)[0]
        if ethertype == 0x0800:
            return _decode_ipv4(data, 16, size)
        if ethertype == 0x86DD:
            return _decode_ipv6(data, 16, size)
        return {"proto": f"SLL(0x{ethertype:04x})", "src": "", "dst": "", "sport": 0, "dport": 0, "size": size}

    return None


# --------------------------------------------------------------------------
# 汇总
# --------------------------------------------------------------------------


def _bump(table: dict, key, packets: int = 1, byte_count: int = 0) -> None:
    row = table.get(key)
    if row is None:
        if len(table) >= _MAX_FLOWS:
            return  # 保护内存：超量后不再收录新条目
        table[key] = [packets, byte_count]
        return
    row[0] += packets
    row[1] += byte_count


def analyze(path: Path, max_packets: int = MAX_PACKETS) -> dict[str, Any]:
    """解析抓包文件，返回结构化统计。格式不认识时抛 CaptureError。"""
    with open(path, "rb") as f:
        magic = f.read(4)
        if len(magic) < 4:
            raise CaptureError("文件过短，不是抓包文件")

        if magic == b"\x0a\x0d\x0d\x0a":
            fmt = "pcapng"
            # 生成器是惰性的：这里先回到文件头，让 _iter_pcapng 自己读 SHB 的块类型
            f.seek(0)
            packets = _iter_pcapng(f, max_packets)
            linktype_hint = None
        elif magic in (b"\xa1\xb2\xc3\xd4", b"\xd4\xc3\xb2\xa1", b"\xa1\xb2\x3c\x4d", b"\x4d\x3c\xb2\xa1"):
            nano = magic in (b"\xa1\xb2\x3c\x4d", b"\x4d\x3c\xb2\xa1")
            endian = "<" if magic in (b"\xd4\xc3\xb2\xa1", b"\x4d\x3c\xb2\xa1") else ">"
            head = f.read(20)
            if len(head) < 20:
                raise CaptureError("pcap 文件头不完整")
            linktype = struct.unpack_from(endian + "I", head, 16)[0]
            linktype_hint = linktype
            fmt = "pcap"
            packets = _iter_pcap(f, endian, nano, linktype, max_packets)
        else:
            raise CaptureError("不是 pcap / pcapng 格式（文件头不匹配）")

        total = 0
        total_bytes = 0
        first_ts: Optional[float] = None
        last_ts: Optional[float] = None
        protocols: dict[str, int] = {}
        flows: dict[tuple, list[int]] = {}
        speakers: dict[str, list[int]] = {}
        ports: dict[tuple, list[int]] = {}
        tcp_flags = {"SYN": 0, "SYN-ACK": 0, "ACK": 0, "RST": 0, "FIN": 0}
        tcp_packets = 0
        rst_pairs: dict[tuple, int] = {}
        linktypes: set[int] = set()

        for ts, size, data, linktype in packets:
            total += 1
            total_bytes += size
            linktypes.add(linktype)
            if ts > 0:
                first_ts = ts if first_ts is None or ts < first_ts else first_ts
                last_ts = ts if last_ts is None or ts > last_ts else last_ts

            info = _decode(data, linktype, size)
            if info is None:
                protocols["未解析"] = protocols.get("未解析", 0) + 1
                continue
            proto = info["proto"]
            protocols[proto] = protocols.get(proto, 0) + 1

            src, dst = info.get("src") or "", info.get("dst") or ""
            sport, dport = info.get("sport") or 0, info.get("dport") or 0
            if src:
                _bump(speakers, src, 1, size)

            if src and dst:
                _bump(flows, (proto, src, sport, dst, dport), 1, size)
            if dport:
                _bump(ports, (proto, dport), 1, size)

            tcp = info.get("tcp")
            if tcp:
                tcp_packets += 1
                if tcp["syn"] and tcp["ack"]:
                    tcp_flags["SYN-ACK"] += 1
                elif tcp["syn"]:
                    tcp_flags["SYN"] += 1
                if tcp["ack"]:
                    tcp_flags["ACK"] += 1
                if tcp["rst"]:
                    tcp_flags["RST"] += 1
                    key = (src, dst, dport)
                    rst_pairs[key] = rst_pairs.get(key, 0) + 1
                if tcp["fin"]:
                    tcp_flags["FIN"] += 1

    if total == 0:
        raise CaptureError("没有解析到任何数据包（文件可能是空的或只有文件头）")

    duration = (last_ts - first_ts) if first_ts is not None and last_ts is not None else 0.0

    top_flows = sorted(flows.items(), key=lambda kv: kv[1][1], reverse=True)[:_TOP_N]
    top_speakers = sorted(speakers.items(), key=lambda kv: kv[1][1], reverse=True)[:_TOP_N]
    top_ports = sorted(ports.items(), key=lambda kv: kv[1][0], reverse=True)[:_TOP_N]

    top_conversations = [
        {
            "proto": key[0],
            "src": key[1],
            "sport": key[2],
            "dst": key[3],
            "dport": key[4],
            "packets": val[0],
            "bytes": val[1],
        }
        for key, val in top_flows
    ]

    anomalies: list[str] = []
    if tcp_packets and tcp_flags["RST"] / tcp_packets > 0.05:
        worst = sorted(rst_pairs.items(), key=lambda kv: kv[1], reverse=True)[:3]
        detail = "、".join(f"{s}→{d}:{p}" for (s, d, p), _ in worst)
        anomalies.append(
            f"TCP RST 占比 {tcp_flags['RST'] / tcp_packets:.1%}，出现大量连接重置（{detail}）"
        )
    if tcp_flags["SYN"] and not tcp_flags["SYN-ACK"]:
        anomalies.append("只有 SYN 没有 SYN-ACK：目标端口可能未监听，或被安全组/防火墙拦截")
    if total and protocols.get("ICMP", 0) / total > 0.05:
        anomalies.append("ICMP 占比偏高，可能存在目标不可达或超时")
    if duration and total / max(duration, 1e-9) > 20000:
        anomalies.append("包速率异常高，需确认是否为环路或扫描")

    return {
        "format": fmt,
        "packets": total,
        "bytes": total_bytes,
        "duration": round(duration, 3),
        "startedAt": _iso(first_ts) if first_ts is not None else None,
        "endedAt": _iso(last_ts) if last_ts is not None else None,
        "linktype": ", ".join(_LINKTYPE_NAMES.get(x, str(x)) for x in sorted(linktypes)) or str(linktype_hint),
        "protocols": dict(sorted(protocols.items(), key=lambda kv: kv[1], reverse=True)),
        "tcpFlags": tcp_flags,
        "topConversations": top_conversations,
        "topSpeakers": [{"ip": k, "packets": v[0], "bytes": v[1]} for k, v in top_speakers],
        "topPorts": [{"proto": k[0], "port": k[1], "packets": v[0], "bytes": v[1]} for k, v in top_ports],
        "anomalies": anomalies,
        "truncated": total >= max_packets,
        "parsedPackets": total,
    }


def summary_text(stats: dict[str, Any], *, top_n: int = 5) -> str:
    """把统计压成给模型看的几行文字。"""
    lines = [
        f"格式 {stats['format']}，链路层 {stats['linktype']}",
        f"共 {stats['packets']} 个包 / {_fmt_bytes(stats['bytes'])}，跨度 {stats['duration']}s"
        f"（{stats['startedAt']} ~ {stats['endedAt']}）",
    ]
    if stats["truncated"]:
        lines.append(f"注意：仅统计了前 {stats['parsedPackets']} 个包，后续未解析")

    protos = list(stats["protocols"].items())[:6]
    if protos:
        lines.append("协议分布：" + "、".join(f"{k} {v}" for k, v in protos))

    if stats["topConversations"]:
        rows = []
        for c in stats["topConversations"][:top_n]:
            rows.append(
                f"{c['src']}:{c['sport']} → {c['dst']}:{c['dport']} ({c['proto']}) "
                f"{c['packets']} 包 / {_fmt_bytes(c['bytes'])}"
            )
        lines.append("Top 会话：\n" + "\n".join(f"- {r}" for r in rows))

    if stats["topPorts"]:
        rows = [f"{p['proto']}/{p['port']} {p['packets']} 包" for p in stats["topPorts"][:top_n]]
        lines.append("Top 端口：" + "、".join(rows))

    flags = stats["tcpFlags"]
    if sum(flags.values()):
        lines.append(
            f"TCP 标志：SYN={flags['SYN']}、SYN-ACK={flags['SYN-ACK']}、"
            f"ACK={flags['ACK']}、RST={flags['RST']}、FIN={flags['FIN']}"
        )

    if stats["anomalies"]:
        lines.append("异常信号：\n" + "\n".join(f"- {a}" for a in stats["anomalies"]))
    else:
        lines.append("异常信号：未发现明显异常（RST/ICMP 比例均在正常范围）")
    return "\n".join(lines)
