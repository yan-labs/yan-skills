"""三段式选人顺位的属性检查：不论原单是谁、哪些候选可用，复审者都不是原单本人，且顺位符合规则。"""
import itertools
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src'))
import routing  # noqa: E402

MAKERS = ['terra', 'sol', 'astra', 'gemini', 'neon', 'grok', 'fable', 'claude-sonnet', None]
ROUTABLE = [name for name, c in routing.CANDIDATES.items() if c.get('to')]


class RoutingTest(unittest.TestCase):
    def test_review_never_picks_maker_and_always_explains(self):
        for maker, risk, rounds in itertools.product(MAKERS, ['high', 'normal'], [0, 1, 2, 3]):
            for size in range(len(ROUTABLE) + 1):
                for up in itertools.combinations(ROUTABLE, size):
                    chain, escalated = routing.review_chain(maker, risk, rounds)
                    name, skipped = routing.pick(chain, lambda n: (n in up, '停用'))
                    self.assertNotIn(maker, chain)
                    self.assertEqual(len(chain), len(set(chain)))
                    if name is None:
                        self.assertFalse(set(chain) & set(up))
                        continue
                    self.assertNotEqual(name, maker)
                    self.assertIn(name, up)
                    self.assertEqual([n for n, _ in skipped], chain[:chain.index(name)])
                    text = '\n'.join(routing.explain('review', name, skipped, maker=maker, risk=risk, risk_reason='x', escalated=escalated))
                    needs_first = risk == 'high' or rounds >= routing.ESCALATE_AFTER
                    self.assertEqual('降级' in text, needs_first and name not in routing.FIRST_TIER)

    def test_first_tier_leads_when_high_risk_or_escalated(self):
        for maker in MAKERS:
            for risk, rounds in (('high', 0), ('normal', 2)):
                chain, _ = routing.review_chain(maker, risk, rounds)
                first = [n for n in routing.FIRST_TIER if n != maker]
                self.assertEqual(set(chain[:len(first)]), set(first))
            chain, _ = routing.review_chain(maker, 'normal', 0)
            self.assertIn(chain[0], routing.SPOT_CHECK)

    def test_cross_vendor_and_front_preferences(self):
        self.assertEqual(routing.review_chain('terra', 'high')[0][:3], ['fable', 'neon', 'astra'])
        self.assertEqual(routing.review_chain('gemini', 'high')[0][:3], ['fable', 'astra', 'neon'])
        self.assertEqual(routing.review_chain('fable', 'high')[0][:2], ['neon', 'astra'])
        self.assertEqual(routing.review_chain('terra', 'high', front='fable')[0][:3], ['neon', 'astra', 'fable'])
        self.assertEqual(routing.review_chain('terra', 'normal')[0][0], 'neon')
        self.assertEqual(routing.review_chain('sol', 'normal')[0][0], 'neon')
        self.assertEqual(routing.review_chain('neon', 'normal')[0][0], 'sol')
        self.assertEqual(routing.stage_chain('brief')[0], ['neon', 'fable'])
        self.assertFalse([n for n in routing.stage_chain('brief')[0] if routing.vendor(n) == 'openai'], '提炼环节不得出现 GPT 档')
        self.assertEqual(routing.stage_chain('patrol')[0], ['gemini', 'sol'])

    def test_identity_and_risk(self):
        self.assertEqual(routing.identity({'to': 'gpt'}), 'terra')
        self.assertEqual(routing.identity({'to': 'gpt', 'tier': 'astra'}), 'astra')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'fable'}), 'fable')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'opus'}), 'claude-opus')
        self.assertEqual(routing.identity({'to': 'gemini'}), 'gemini')
        self.assertEqual(routing.risk_of({'auth': ['deploy-prod']})[0], 'high')
        self.assertEqual(routing.risk_of({'actions': ['付费']})[0], 'high')
        self.assertEqual(routing.risk_of({}, '把旧数据迁移到新表')[0], 'high')
        self.assertEqual(routing.risk_of({}, '给列表加一个排序按钮')[0], 'normal')
        self.assertEqual(routing.risk_of({}, '搜索 p95 降到 1/100，先实测线上基线')[0], 'normal')
        self.assertEqual(routing.risk_of({}, '修改生产数据的写入开关')[0], 'high')
        # --risk normal 只能覆盖正文关键词的推断，不能给含发布、付费的原单降档。
        self.assertEqual(routing.risk_of({'auth': ['deploy-prod']}, '', 'normal')[0], 'high')
        self.assertEqual(routing.risk_of({'actions': ['付费']}, '', 'normal')[0], 'high')
        self.assertEqual(routing.risk_of({}, '把旧数据迁移到新表', 'normal')[0], 'normal')
        self.assertEqual(routing.risk_of({'auth': ['deploy-test'], 'actions': ['部署']})[0], 'normal')

    def test_unrouted_candidate_is_skipped_with_reason(self):
        # 不依赖具体路由名：任何未上线（to 为 None）的候选都被跳过并说明原因。
        routing.CANDIDATES['draft'] = {'label': '还没接的候选', 'vendor': 'x', 'to': None}
        self.addCleanup(routing.CANDIDATES.pop, 'draft')
        unrouted = [n for n, c in routing.CANDIDATES.items() if not c.get('to')]
        self.assertEqual(unrouted, ['draft'])
        name, skipped = routing.pick([*unrouted, 'astra'], lambda n: (True, ''))
        self.assertEqual(name, 'astra')
        self.assertEqual([s[0] for s in skipped], unrouted)
        self.assertTrue(all('未上线' in s[1] for s in skipped))
        front, front_skipped = routing.pick(routing.stage_chain('brief')[0], lambda n: (True, ''))
        self.assertNotEqual(routing.vendor(front), 'openai')
        self.assertEqual(front, 'neon')

    def test_neon_is_routed_with_own_identity_and_channel(self):
        neon, agy = routing.CANDIDATES['neon'], routing.CANDIDATES['gemini']
        self.assertEqual((neon['to'], neon['model'], neon['channel']), ('gemini', 'kollab-gateway-neon', 'gemini'))
        self.assertEqual((agy['to'], agy.get('model'), agy['channel']), ('gemini', None, 'gemini-sub'))
        for route in ('kollab-gateway-neon', 'kollab-gateway', 'kollab-gateway-argon'):
            self.assertEqual(routing.identity({'to': 'gemini', 'model': route}), 'neon')
        self.assertEqual(routing.identity({'to': 'gemini'}), 'gemini')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'kollab-gateway-copy'}), 'gemini')
        self.assertNotIn('neon', routing.review_chain('neon', 'high')[0])
        self.assertIn('gemini', routing.review_chain('neon', 'normal')[0])


if __name__ == '__main__':
    unittest.main()
