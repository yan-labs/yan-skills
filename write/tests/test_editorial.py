"""守护 write Skill 入口约束、动笔前与对抗式审稿引用，以及跨 Skill 编号兼容。仅用标准库。"""
from pathlib import Path
import re
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/check.py'


class EditorialGuardrails(unittest.TestCase):
    def test_skill_frontmatter_and_size(self):
        skill = (ROOT / 'SKILL.md').read_text(encoding='utf-8')
        m = re.match(r'^---\n(.*?)\n---\n', skill, re.S)
        self.assertIsNotNone(m)
        desc = None
        for line in m.group(1).splitlines():
            if line.startswith('description:'):
                desc = line.split(':', 1)[1].strip()
                break
        self.assertIsNotNone(desc)
        self.assertLessEqual(len(desc.encode('utf-8')), 200,
                             f'description 超出 200B 上限：{len(desc.encode("utf-8"))}B')
        for trigger in ('write', '写文案', '去AI味', '别扭', 'humanize', 'rewrite',
                        'proofread', 'landing page copy'):
            self.assertIn(trigger, desc)
        lines = skill.splitlines()
        self.assertLessEqual(len(lines), 90, f'SKILL.md 过长（{len(lines)} 行）')
        self.assertIn('references/editorial-checks.md', skill)

    def test_editorial_checks_structure_and_clean(self):
        path = ROOT / 'references/editorial-checks.md'
        text = path.read_text(encoding='utf-8')
        for marker in ('写给谁', '已知', '缺口', '论点', '只有作者能给的素材',
                       '最多 3 问', '纯翻译', '可复制测试', '最强反对者',
                       'https://x.com/addyosmani/status/2130198795678015606'):
            self.assertIn(marker, text)
        r = subprocess.run([sys.executable, str(SCRIPT), str(path)],
                           text=True, capture_output=True)
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_review_card_keeps_blog_numbered_items(self):
        # blog/references/writer-brief.md 依赖 review.md 第 2、3 条编号
        review = (ROOT / 'references/cards/review.md').read_text(encoding='utf-8')
        self.assertRegex(review, r'(?m)^2\. \*\*官方层逐条。\*\*')
        self.assertRegex(review, r'(?m)^3\. \*\*体检。\*\*')
        self.assertRegex(review, r'(?m)^7\. \*\*对抗式审稿')
        self.assertIn('../editorial-checks.md', review)

    def test_relative_markdown_links_in_write(self):
        for md in ROOT.rglob('*.md'):
            if 'fixtures' in md.parts:
                continue
            text = md.read_text(encoding='utf-8')
            for target in re.findall(r'\[[^\]]*\]\(([^)\s]+)\)', text):
                if re.match(r'^(https?:|#|mailto:|tel:)', target):
                    continue
                bare = target.split('#', 1)[0]
                if bare:
                    self.assertTrue((md.parent / bare).resolve().exists(),
                                    f'断链：{md.relative_to(ROOT)} -> {target}')


if __name__ == '__main__':
    unittest.main()
