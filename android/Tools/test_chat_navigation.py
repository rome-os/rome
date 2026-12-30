"""Run with ANDROID_SERIAL=emulator-5590 python3 Tools/test_chat_navigation.py.

Use a dedicated English phone emulator with the debug APK installed and the
software keyboard enabled. Run once with gesture navigation and once with
three buttons. Each test restarts Rome Dev against a local test server.
"""

import json
import os
import re
import subprocess
import threading
import time
import unittest
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TASK = {"id": "task", "name": "Lisbon itinerary"}
QUOTE = "Which day works best?"
REPLY = json.dumps([
    {"type": "reply_to", "messageId": "1", "author": "agent", "text": QUOTE},
    {"type": "text", "content": "Saturday morning."},
])


def message(key, role, content):
    return dict(id=key, role=role, content=content, sessionId="concierge",
                chatThreadId="1", createdAt="2026-12-19T11:00:00Z")


class Rome(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path.split("?")[0]
        if path.endswith("/thread") or path == "/api/chat/sessions/concierge/messages":
            self.reply({"messages": [message("1", "assistant", QUOTE), message("2", "user", REPLY)]})
        elif path.endswith("/tasks"):
            row = {"kind": "task", "task": {"id": "t1", "title": TASK["name"], "status": "active", "chat": TASK}}
            self.reply({"groups": [{"key": "active", "items": [row]}]})
        elif path == "/api/concierge/chats":
            self.reply({"chats": [{"id": "concierge", "main": True}]})
        elif path == "/api/chat/sessions/search":
            self.reply([{"session": {"id": "concierge", "kind": "main"},
                         "message": {"id": "m2", "snippet": "Lisbon flights"}},
                        {"session": {"id": "past", "kind": "task", "name": "Past trip"},
                         "message": {"id": "m1", "snippet": "Lisbon in June"}}])
        elif path == "/api/chat/sessions/past":
            self.reply({"id": "past", "name": "Past trip", "archivedAt": "2026-12-19T11:00:00Z"})
        elif path == "/api/chat/sessions/past/messages":
            self.reply({"messages": []})
        elif path == "/api/chat/sessions":
            self.reply([TASK])
        elif path.endswith("/turns"):
            self.reply([])
        else:
            self.reply({}, 404 if path.startswith("/ws/") else 200)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.reply({})

    def reply(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        if self.path.endswith("/auth/login"):
            self.send_header("Set-Cookie", "rome_session=test; Path=/")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True, timeout=15).strip()


def screen(*labels, ready=lambda items: True):
    deadline = time.monotonic() + 12
    items = {}
    while True:
        xml = adb("exec-out", "uiautomator", "dump", "/dev/tty")
        if "</hierarchy>" in xml:
            root = ET.fromstring(xml.split("</hierarchy>")[0] + "</hierarchy>")
            items = {}
            for node in root.iter("node"):
                label = node.get("text") or node.get("content-desc")
                if label:
                    items.setdefault(label, []).append(tuple(map(int, re.findall(r"-?\d+", node.get("bounds")))))
            if all(label in items for label in labels) and ready(items):
                return items
        if time.monotonic() >= deadline:
            raise AssertionError(f"Expected {labels} on screen, found {list(items)}")


def tap(bounds):
    left, top, right, bottom = bounds
    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))


class ChatFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not os.environ.get("ANDROID_SERIAL", "").startswith("emulator-"):
            raise RuntimeError("Set ANDROID_SERIAL to a dedicated emulator")
        server = ThreadingHTTPServer(("127.0.0.1", 0), Rome)
        cls.addClassCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.shutdown)
        port = adb("reverse", "tcp:0", f"tcp:{server.server_port}")
        cls.addClassCleanup(adb, "reverse", "--remove", f"tcp:{port}")
        cls.origin = f"http://main.rome.localhost:{port}"
        cls.addClassCleanup(adb, "shell", "am", "force-stop", "cc.romeos.mobile.dev")

    def setUp(self):
        adb("shell", "am", "start", "-S", "-W", "-n", "cc.romeos.mobile.dev/cc.romeos.mobile.MainActivity",
            "--es", "localOrigin", self.origin, "--es", "localUser", "test", "--es", "localPassword", "mock")
        self.chat = screen("More options", QUOTE, "Message")


class ChatNavigationTest(ChatFixture):
    def search(self, chat):
        tap(chat["Open menu"][0])
        tap(screen("Search")["Search"][0])
        screen("Search messages in Chat and tasks")
        adb("shell", "input", "text", "Lisbon")
        return screen("Lisbon flights", "Lisbon in June")

    def test_back_closes_drawer_before_search(self):
        results = self.search(self.chat)
        tap(results["Open menu"][0])
        screen("Close navigation menu")
        adb("shell", "input", "keyevent", "BACK")
        self.assertNotIn("Close navigation menu", screen("Lisbon", "Lisbon flights"))

    def test_back_preserves_the_chain_but_selecting_its_chat_leaves_it(self):
        tap(max(self.chat[QUOTE]))
        self.search(screen("Close reply chain", "Open menu"))
        if "mInputShown=true" in adb("shell", "dumpsys", "input_method"):
            adb("shell", "input", "keyevent", "BACK")
        adb("shell", "input", "keyevent", "BACK")
        results = self.search(screen("Close reply chain", "Open menu"))
        tap(results["Lisbon flights"][0])
        self.assertNotIn("Close reply chain", screen("More options", QUOTE, "Message"))

    def test_search_opens_a_task_archived_after_the_search_and_keeps_the_query(self):
        results = self.search(self.chat)
        tap(results["Lisbon in June"][0])
        task = screen("Back", "This chat is archived")
        self.assertNotIn("Message", task)
        tap(task["Back"][0])
        screen("Lisbon", "Lisbon in June")

    def test_back_closes_drawer_before_reply_chain(self):
        # The quote inside the outgoing bubble is to the right of the original.
        tap(max(self.chat[QUOTE]))
        tap(screen("Close reply chain", "Open menu")["Open menu"][0])
        screen("Close navigation menu")
        adb("shell", "input", "keyevent", "BACK")
        self.assertNotIn("Close navigation menu", screen("Close reply chain"))
        adb("shell", "input", "keyevent", "BACK")
        self.assertNotIn("Close reply chain", screen("More options", "Message"))

    def test_attachment_menu_keeps_the_keyboard_open(self):
        closed = self.chat["Attachment"][0]
        tap(self.chat["Message"][0])
        opened = screen("Attachment", ready=lambda items: items["Attachment"][0][3] < closed[3])["Attachment"][0]
        tap(opened)
        screen("Take photo", "Add photos", "Files")
        self.assertTrue("mInputShown=true" in adb("shell", "dumpsys", "input_method"), "Attachment menu hid the keyboard")
        adb("shell", "input", "keyevent", "BACK")
        self.assertEqual(opened, screen("Attachment")["Attachment"][0])
        adb("shell", "input", "text", "x")
        screen("x")
        adb("shell", "input", "keyevent", "DEL")
        screen("Message")

    def composer_bottoms(self, chat):
        # The attachment button stays at the bottom of the composer as the editor expands.
        closed = chat["Attachment"][0][3]
        tap(chat["Message"][0])
        opened = screen("Attachment")["Attachment"][0][3]
        self.assertLess(opened, closed, "Enable the software keyboard on this emulator")
        adb("shell", "input", "keyevent", "BACK")
        return closed, opened

    def test_task_and_chat_composers_align_with_and_without_keyboard(self):
        main = self.composer_bottoms(self.chat)
        tap(screen("More options")["More options"][0])
        tap(screen("Tasks")["Tasks"][0])
        tap(screen(TASK["name"])[TASK["name"]][0])
        task = self.composer_bottoms(screen("Back", "Message", "Attachment"))
        self.assertEqual(main, task)


if __name__ == "__main__":
    unittest.main()
