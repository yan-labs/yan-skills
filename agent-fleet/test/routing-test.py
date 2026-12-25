"""角色选人顺位属性检查（2026-12-26 定稿）：
- 默认执行（不点名）：Apily Neon（xhigh）优先，停用/没额度落到 agy，不再自动选 Codex/GPT；
- 独立复核一律新会话：Apily Neon（xhigh）优先，停用/没额度落到 agy，不用 GPT/Fable/Astra/Opus，允许同模型新会话；
- 前端单：Apily Neon（xhigh）优先，停用/没额度落到 agy，不派 GPT；
- 巡检（含 snapshot-patrol）：Apily Neon（xhigh）优先，停用/没额度落到 agy，再 Claude Sonnet，不派 GPT。
"""
import itertools
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src'))
import executor_caps  # noqa: E402
import order  # noqa: E402
import routing  # noqa: E402

MAKERS = ['terra', 'sol', 'astra', 'gemini', 'neon', 'grok', 'fable', 'sonnet', None]
ROUTABLE = [name for name, c in routing.CANDIDATES.items() if c.get('to')]


class RoutingTest(unittest.TestCase):
    def test_review_chain_never_uses_expensive_or_gpt_models_and_always_explains(self):
        for maker, risk, rounds in itertools.product(MAKERS, ['high', 'normal'], [0, 1, 2, 3]):
            chain, escalated = routing.review_chain(maker, risk, rounds)
            self.assertEqual(chain[0], 'neon')
            self.assertEqual(chain[1], 'gemini')
            self.assertEqual(len(chain), len(set(chain)))
            for forbidden in ('fable', 'astra', 'terra', 'sol', 'grok'):
                self.assertNotIn(forbidden, chain)
            for size in range(len(ROUTABLE) + 1):
                for up in itertools.combinations(ROUTABLE, size):
                    name, skipped = routing.pick(chain, lambda n: (n in up, '停用'))
                    if name is None:
                        self.assertFalse(set(chain) & set(up))
                        continue
                    self.assertIn(name, up)
                    self.assertEqual([n for n, _ in skipped], chain[:chain.index(name)])
                    text = '\n'.join(routing.explain('review', name, skipped, maker=maker, risk=risk, risk_reason='x', escalated=escalated))
                    self.assertEqual('降级' in text, name not in routing.REVIEW_PRIMARY)

    def test_stage_chains_match_final_rules(self):
        for stage in ('default', None, 'brief', 'review', 'patrol'):
            chain, _ = routing.stage_chain(stage, 'gemini', 'normal')
            self.assertEqual(chain[0], 'neon', f'{stage} 应优先选 Apily Neon')
            self.assertEqual(chain[1], 'gemini', f'{stage} 次选应为 agy')
            self.assertFalse([n for n in chain if routing.vendor(n) == 'openai'], f'{stage} 不得出现 GPT/Codex 档')
        self.assertEqual(routing.stage_chain('default')[0], ['neon', 'gemini'])
        self.assertEqual(routing.review_chain('astra', 'high')[0], ['neon', 'gemini'])
        self.assertEqual(routing.review_chain('sol', 'high')[0], ['neon', 'gemini'])
        self.assertEqual(routing.review_chain('neon', 'normal')[0], ['neon', 'gemini'])
        self.assertEqual(routing.stage_chain('brief')[0], ['neon', 'gemini'])
        self.assertEqual(routing.stage_chain('patrol')[0], ['neon', 'gemini', 'sonnet'])

    def test_review_falls_back_to_neon_never_gpt(self):
        chain, _ = routing.review_chain('sol')
        selected, _ = routing.pick(chain, lambda n: (True, ''))
        self.assertEqual(selected, 'neon')
        self.assertEqual(routing.CANDIDATES[selected]['model'], 'apily-neon')
        self.assertEqual(routing.CANDIDATES[selected]['effort'], 'xhigh')
        selected, _ = routing.pick(chain, lambda n: (n != 'neon', '停用'))
        self.assertEqual(selected, 'gemini')
        self.assertEqual(routing.CANDIDATES[selected]['channel'], 'gemini-sub')
        selected, _ = routing.pick(chain, lambda n: (n in ('sol', 'astra'), '停用'))
        self.assertIsNone(selected)

    def test_helium_always_uses_xhigh_on_the_agy_subscription(self):
        native_models = [f'gemini-helium-{tier}' for tier in ('low', 'medium', 'high', 'xhigh')]
        for model in ('agy-helium', *native_models):
            with self.subTest(model=model):
                for effort in (None, 'low', 'medium', 'high', 'xhigh'):
                    self.assertEqual(routing.resolve_agy_model(model, effort), 'gemini-helium-xhigh')
                self.assertEqual(routing.identity({'to': 'gemini', 'model': model}), 'agy-helium')
                self.assertIsNone(routing.gateway_route('gemini', model))
                self.assertEqual(order.channel_of('gemini', model), 'gemini-sub')
                self.assertEqual(order.executor_of_route(model), 'gemini-sub')
                self.assertEqual(executor_caps.cap_key_of_model(model), 'agy')
                self.assertEqual(executor_caps.normalize_maker_key(model), 'agy')
        for model in ('gemini-helium', 'gemini-helium-max'):
            self.assertIsNone(routing.resolve_agy_model(model))
            self.assertIsNone(executor_caps.cap_key_of_model(model))
            self.assertEqual(order.executor_of_route(model), 'gemini')
        self.assertEqual(routing.CANDIDATES['agy-helium']['model'], 'gemini-helium-xhigh')
        self.assertEqual(routing.CANDIDATES['agy-helium']['channel'], 'gemini-sub')

    def test_codex_tier_and_effort_defaults(self):
        for meta, tier, effort in (
            ({}, 'terra', 'high'),
            ({'review': True, 'level': 'L4'}, 'sol', 'medium'),
            ({'for': 'maker'}, 'sol', 'medium'),
            ({'type': 'review'}, 'sol', 'medium'),
            ({'type': 'incident'}, 'sol', 'high'),
            ({'type': 'troubleshoot'}, 'sol', 'high'),
            ({'level': 'L3'}, 'sol', 'high'),
            ({'scenes': ['sync-reconnect']}, 'sol', 'high'),
        ):
            with self.subTest(meta=meta):
                self.assertEqual(routing.codex_default_tier(meta), tier)
                self.assertEqual(routing.codex_default_effort(dict(meta, to='gpt', tier=tier)), effort)

    def test_identity_and_risk(self):
        self.assertEqual(routing.identity({'to': 'gpt', 'tier': 'terra'}), 'terra')
        self.assertEqual(routing.identity({'to': 'gpt', 'terra': True}), 'terra')
        self.assertEqual(routing.identity({'to': 'gpt'}), 'sol')
        self.assertEqual(routing.identity({'to': 'gpt', 'tier': 'astra'}), 'astra')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'fable'}), 'fable')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'sonnet'}), 'sonnet')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'opus'}), 'claude-opus')
        self.assertEqual(routing.identity({'to': 'gemini'}), 'gemini')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'agy-sonnet'}), 'agy-sonnet')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'claude-opus-5-5-high'}), 'agy-opus')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'agy-carbon'}), 'agy-carbon')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'agy-neon'}), 'gemini')
        self.assertEqual(routing.resolve_agy_model('agy-carbon'), 'gemini-4-carbon-medium')
        self.assertEqual(routing.resolve_agy_model('agy-carbon', 'low'), 'gemini-4-carbon-low')
        self.assertEqual(routing.resolve_agy_model('agy-carbon', 'high'), 'gemini-4-carbon-high')
        self.assertEqual(routing.resolve_agy_model('agy-carbon', 'xhigh'), 'gemini-4-carbon-high')
        self.assertEqual(routing.resolve_agy_model('agy-neon'), 'gemini-4-neon-high')
        self.assertEqual(routing.resolve_agy_model('agy-neon', 'xhigh'), 'gemini-4-neon-xhigh')
        self.assertEqual(routing.resolve_agy_model('gemini-4-carbon-medium'), 'gemini-4-carbon-medium')
        self.assertEqual(routing.CANDIDATES['agy-sonnet']['channel'], 'agy-claude')
        self.assertEqual(routing.CANDIDATES['agy-opus']['channel'], 'agy-claude')
        self.assertEqual(routing.CANDIDATES['agy-carbon']['channel'], 'gemini-sub')
        self.assertEqual(routing.CANDIDATES['agy-neon']['channel'], 'gemini-sub')
        self.assertEqual(routing.resolve_agy_model('agy-sonnet'), 'claude-sonnet-5-5-high')
        self.assertEqual(routing.resolve_agy_model('agy-sonnet', 'low'), 'claude-sonnet-5-5-low')
        self.assertEqual(routing.resolve_agy_model('agy-opus'), 'claude-opus-5-5-high')
        self.assertEqual(routing.resolve_agy_model('claude-opus-5-5-medium'), 'claude-opus-5-5-medium')
        self.assertIsNone(routing.resolve_agy_model('claude-opus'))
        self.assertIsNone(routing.resolve_agy_model('claude-sonnet'))
        self.assertIsNone(routing.resolve_agy_model('gemini-4-neon'))
        self.assertEqual(routing.risk_of({'auth': ['deploy-prod']})[0], 'high')
        self.assertEqual(routing.risk_of({'actions': ['付费']})[0], 'high')
        self.assertEqual(routing.risk_of({}, '把旧数据迁移到新表')[0], 'high')
        self.assertEqual(routing.risk_of({}, '给列表加一个排序按钮')[0], 'normal')
        self.assertEqual(routing.risk_of({}, '搜索 p95 降到 1/100，先实测线上基线')[0], 'normal')
        self.assertEqual(routing.risk_of({}, '修改生产数据的写入开关')[0], 'high')
        self.assertEqual(routing.risk_of({'auth': ['deploy-prod']}, '', 'normal')[0], 'high')
        self.assertEqual(routing.risk_of({'actions': ['付费']}, '', 'normal')[0], 'high')
        self.assertEqual(routing.risk_of({}, '把旧数据迁移到新表', 'normal')[0], 'normal')
        self.assertEqual(routing.risk_of({'auth': ['deploy-test'], 'actions': ['部署']})[0], 'normal')

    def test_unrouted_candidate_is_skipped_with_reason(self):
        routing.CANDIDATES['draft'] = {'label': '还没接的候选', 'vendor': 'x', 'to': None}
        self.addCleanup(routing.CANDIDATES.pop, 'draft')
        unrouted = ['fable', 'draft']
        name, skipped = routing.pick([*unrouted, 'gemini'], lambda n: (True, ''))
        self.assertEqual(name, 'gemini')
        self.assertEqual([s[0] for s in skipped], unrouted)
        self.assertTrue(all('未上线' in s[1] for s in skipped))
        front, _ = routing.pick(routing.stage_chain('brief')[0], lambda n: (True, ''))
        self.assertNotEqual(routing.vendor(front), 'openai')
        self.assertEqual(front, 'neon')

    def test_bailian_routes_are_named_only_and_never_candidates(self):
        for route in ('bailian-qwen4-max', 'bailian-deepseek-flash'):
            self.assertEqual(routing.gateway_route('gemini', route), route)
            self.assertIsNone(routing.gateway_route('gpt', route))
            self.assertIsNone(routing.identity({'to': 'gemini', 'model': route}))
        self.assertIsNone(routing.gateway_route('gemini', 'bailian'))
        for name, candidate in routing.CANDIDATES.items():
            self.assertNotEqual(candidate.get('channel'), 'bailian', name)
            self.assertFalse(str(candidate.get('model') or '').startswith('bailian-'), name)

    def test_neon_is_routed_with_own_identity_and_channel(self):
        neon, agy = routing.CANDIDATES['neon'], routing.CANDIDATES['gemini']
        self.assertEqual((neon['to'], neon['model'], neon['channel'], neon['effort']), ('gemini', 'apily-neon', 'apily', 'xhigh'))
        self.assertEqual((agy['to'], agy.get('model'), agy['channel']), ('gemini', None, 'gemini-sub'))
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'apily-neon'}), 'neon')
        self.assertEqual(routing.identity({'to': 'gemini'}), 'gemini')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'agy-sonnet'}), 'agy-sonnet')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'claude-opus-5-5-high'}), 'agy-opus')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'agy-carbon'}), 'agy-carbon')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'agy-neon'}), 'gemini')
        self.assertEqual(routing.resolve_agy_model('agy-carbon'), 'gemini-4-carbon-medium')
        self.assertEqual(routing.resolve_agy_model('agy-carbon', 'low'), 'gemini-4-carbon-low')
        self.assertEqual(routing.resolve_agy_model('agy-carbon', 'high'), 'gemini-4-carbon-high')
        self.assertEqual(routing.resolve_agy_model('agy-carbon', 'xhigh'), 'gemini-4-carbon-high')
        self.assertEqual(routing.resolve_agy_model('agy-neon'), 'gemini-4-neon-high')
        self.assertEqual(routing.resolve_agy_model('agy-neon', 'xhigh'), 'gemini-4-neon-xhigh')
        self.assertEqual(routing.resolve_agy_model('gemini-4-carbon-medium'), 'gemini-4-carbon-medium')
        self.assertEqual(routing.CANDIDATES['agy-sonnet']['channel'], 'agy-claude')
        self.assertEqual(routing.CANDIDATES['agy-opus']['channel'], 'agy-claude')
        self.assertEqual(routing.CANDIDATES['agy-carbon']['channel'], 'gemini-sub')
        self.assertEqual(routing.CANDIDATES['agy-neon']['channel'], 'gemini-sub')
        self.assertEqual(routing.resolve_agy_model('agy-sonnet'), 'claude-sonnet-5-5-high')
        self.assertEqual(routing.resolve_agy_model('agy-sonnet', 'low'), 'claude-sonnet-5-5-low')
        self.assertEqual(routing.resolve_agy_model('agy-opus'), 'claude-opus-5-5-high')
        self.assertEqual(routing.resolve_agy_model('claude-opus-5-5-medium'), 'claude-opus-5-5-medium')
        self.assertIsNone(routing.resolve_agy_model('claude-opus'))
        self.assertIsNone(routing.resolve_agy_model('claude-sonnet'))
        self.assertIsNone(routing.resolve_agy_model('gemini-4-neon'))
        self.assertIn('neon', routing.review_chain('neon', 'high')[0])
        self.assertIn('gemini', routing.review_chain('neon', 'normal')[0])


if __name__ == '__main__':
    unittest.main()
