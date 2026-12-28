var FTParamEstimator = (function () {
  'use strict';

  // Exact per-module parameter formulas derived from the PyTorch sources in
  // transformer-encoder-frankestein (src/model/**). Verified against
  // full_tests/param_count_check.py ground truth (98 example configs) via
  // full_tests/param_estimate_check.mjs.

  function getDeep(obj, dotted) {
    if (!obj || !dotted) return undefined;
    var cur = obj;
    var parts = dotted.split('.');
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  // Resolve hierarchical (new schema) then legacy flat path.
  function pick(m, newPath, legacyPath, dflt) {
    var v = getDeep(m, newPath);
    if (v === undefined) v = getDeep(m, legacyPath);
    return v === undefined ? dflt : v;
  }

  function toNum(v, dflt) {
    if (v === undefined || v === null || v === '') return dflt;
    var n = typeof v === 'number' ? v : parseFloat(v);
    return isNaN(n) ? dflt : n;
  }

  function toBool(v, dflt) {
    if (v === undefined || v === null) return dflt;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return v === 'true' || v === 'True' || v === '1';
    return dflt;
  }

  // ---- next-prime helper (Engram N-gram hash embedding tables) ----
  function isPrime(n) {
    if (n < 2) return false;
    if (n < 4) return true;
    if (n % 2 === 0) return false;
    for (var d = 3; d * d <= n; d += 2) if (n % d === 0) return false;
    return true;
  }
  function nextPrime(start, seen) {
    var c = start + 1;
    while (!(isPrime(c) && !seen[c])) c++;
    return c;
  }
  function sumEngramPrimes(vocab, nGramTypes, headsPerGram) {
    // Mirrors NgramHasher: distinct primes strictly above vocab_size-1.
    var seen = {};
    var total = 0;
    var searchStart = vocab - 1;
    for (var i = 0; i < nGramTypes * headsPerGram; i++) {
      var p = nextPrime(searchStart, seen);
      seen[p] = true;
      total += p;
      searchStart = p;
    }
    return total;
  }

  function format(n) {
    if (!isFinite(n) || n < 0) return '—';
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
  }

  // ---- Per-mixer parameter counts (exact, bias-free unless noted) ----
  // All use H = hidden, hd = head_dim, nH = num_heads.
  function mixerParams(t, m, H, nH, nKv, fH, normType, useBitnet) {
    var hd = H / nH;
    var kv = hd * nKv;               // KV projection width (num_kv_heads*head_dim)
    var q = H * H, o = H * H;        // default Q and O projections
    var k = H * H, v = H * H;
    var r;                            // latent rank (per-variant below)
    switch (t) {
      // ---- Dense ----
      case 'sigmoid':
        return 4 * H * H + nH;      // Q,K,V,O (bias-free) + per-head logit bias b
      // ---- Continuum Attention (arXiv:2610.20586) ----
      // Q,K,V,O (bias-free) = 4H²; the learned per-head log score gain
      // γ = exp(ρ) adds nH when attention.ca.learned_gain is true (default).
      case 'ca': {
        var caLearn = toBool(pick(m, 'attention.ca.learned_gain', 'ca_learned_gain', true), true);
        return 4 * H * H + (caLearn ? nH : 0);
      }
      // ---- Multi-Token Attention (arXiv:2504.00927) ----
      // Q,K,V,O (bias-free) = 4H². Key-query kernels: one (cq×ck) per head
      // pre-softmax and one post-softmax ⇒ 2·nH·cq·ck. Head mixing: one
      // non-overlapping (nH/ch)×ch×ch kernel ⇒ nH·ch (ch clamped to a
      // divisor of nH; ch = 1 disables the head conv). Gated group norm:
      // affine weight+bias over H channels (2H) plus one sigmoid gate per
      // head (nH). ck is forced odd.
      case 'mta': {
        var mtaCq = Math.max(1, Math.round(toNum(pick(m, 'attention.mta.cq', 'mta_cq', 6), 6)));
        var mtaCk = Math.max(1, Math.round(toNum(pick(m, 'attention.mta.ck', 'mta_ck', 11), 11)));
        if (mtaCk % 2 === 0) mtaCk += 1;
        var mtaCh = Math.max(1, Math.round(toNum(pick(m, 'attention.mta.ch', 'mta_ch', 16), 16)));
        mtaCh = Math.min(mtaCh, nH);
        while (nH % mtaCh !== 0) mtaCh -= 1;   // largest divisor of nH ≤ ch
        var mtaNorm = toBool(pick(m, 'attention.mta.gated_group_norm', 'mta_gated_group_norm', true), true);
        return 4 * H * H + 2 * nH * mtaCq * mtaCk
          + (mtaCh > 1 ? nH * mtaCh : 0)
          + (mtaNorm ? 2 * H + nH : 0);
      }
      // ---- First Passage Attention (arXiv:2610.22714) ----
      // Q,K,V,O (bias-free) = 4H²; field projection H→3·nH WITH bias
      // (paper Table 15) = 3·nH·(H+1); learned per-head strength β = nH.
      case 'fpa':
        return 4 * H * H + 3 * nH * (H + 1) + nH;
      // ---- ProbSparse / Deep Sparse Conformer (arXiv:2209.00260) ----
      // Q,K,V,O (bias-free) = 4H²; the relative-position projection W_P of
      // Algorithm 1 adds H²; the two per-head query bias vectors U₁,U₂
      // (shape nH×hd each) add 2H.
      case 'probsparse':
        return 5 * H * H + 2 * H;
      // ---- Exclusive Self Attention (arXiv:2603.09078) ----
      // Q,K,V,O (bias-free) = 4H²; the post-SDPA exclusion adds no parameters.
      case 'xsa':
      case 'standard':
      case 'titan':
      case 'sparse_transformer':
      case 'longformer':
      case 'bigbird':
      case 'sparge':
      case 'fasa':
      case 'iha':
        return 4 * H * H;            // Q,K,V,O (bias=False everywhere)
      // ---- Fast Conformer limited-context attention (arXiv:2305.05084) ----
      // q/k/v/out = 4H^2; the optional separate global q/k/v set (§2.2) adds
      // 3H^2. No global-token embeddings (globals are head positions).
      case 'fastconformer': {
        var fcSep = toBool(pick(m, 'attention.fastconformer.global_attn_separate',
                                'fastconformer_global_attn_separate', false), false);
        return 4 * H * H + (fcSep ? 3 * H * H : 0);
      }
      case 'gated_softmax':
        return 5 * H * H;            // + gate_proj
      // ---- Conformer (arXiv:2005.08100) ----
      // Repository integration: the mixer owns only the macaron FFN1, the
      // MHSA and the convolution module; the outer HybridLayer FFN plays the
      // role of FFN2 and stays in the `ffn` bucket.
      //   q/k/v/out          BitLinear/nn.Linear, bias=False (2H² + 2·H·kv)
      //   ff_in/ff_out       H→fH→H, nn.Linear biases; BitLinear bias=False
      //   norm_ffn1/attn/conv get_norm(config) each (always allocated,
      //                      even with macaron=False)
      //   conv.pointwise_in  Conv1d(H→2H, k=1) → 2H² + 2H
      //   conv.depthwise     Conv1d(H→H, k, groups=H, bias=False) → H·k
      //   conv.norm          BatchNorm1d/GroupNorm/LayerNorm → 2H
      //   conv.pointwise_out Conv1d(H→H, k=1) → H² + H
      case 'conformer': {
        var cfK = toNum(pick(m, 'attention.conformer.kernel_size', 'conformer_kernel_size', 32), 32);
        var cfMacaron = toBool(pick(m, 'attention.conformer.macaron', 'conformer_macaron', true), true);
        var cfP = 2 * H * H + 2 * (H * kv);
        if (cfMacaron) {
          cfP += H * fH + (useBitnet ? 0 : fH);
          cfP += fH * H + (useBitnet ? 0 : H);
        }
        cfP += 3 * normParams(normType, H);
        cfP += 2 * H * H + 2 * H;     // pointwise_in
        cfP += H * cfK;              // depthwise (bias=False)
        cfP += 2 * H;                // conv norm (batch/group/layer)
        cfP += H * H + H;            // pointwise_out
        return cfP;
      }
      // ---- Gated MLA (DeepSeek-style latent KV + full-rank output gate) ----
      // q path: optional low-rank bottleneck H→rq→nH·qk_dim, else direct
      // H→nH·qk_dim; joint KV latent H→r_kv with nope/rope/v up-projections;
      // optional full-rank input-dependent gate H→nH·v_dim; O nH·v_dim→H.
      // All projections are bias-free (BitLinear or nn.Linear).
      case 'gmla': {
        var gmNope = toNum(pick(m, 'attention.gmla.qk_nope_head_dim', 'gmla_qk_nope_head_dim', 128), 128);
        var gmRope = toNum(pick(m, 'attention.gmla.qk_rope_head_dim', 'gmla_qk_rope_head_dim', 64), 64);
        var gmV = toNum(pick(m, 'attention.gmla.v_head_dim', 'gmla_v_head_dim', 128), 128);
        var gmRkv = toNum(pick(m, 'attention.gmla.latent_rank', 'gmla_latent_rank', 512), 512);
        var gmRq = toNum(pick(m, 'attention.gmla.q_lora_rank', 'gmla_q_lora_rank', 0), 0);
        var gmNoPe = toBool(pick(m, 'attention.gmla.use_nope', 'gmla_use_nope', true), true);
        var gmGate = toBool(pick(m, 'attention.gmla.use_output_gate', 'gmla_use_output_gate', true), true);
        var gmQk = gmNope + (gmNoPe ? 0 : gmRope);
        var gm = gmRq > 0 ? H * gmRq + gmRq * nH * gmQk : H * nH * gmQk;
        gm += H * gmRkv;                       // dkv_proj
        gm += gmRkv * nH * gmNope;             // uk_nope_proj
        if (!gmNoPe) gm += gmRkv * nH * gmRope; // uk_rope_proj
        gm += gmRkv * nH * gmV;                // uv_proj
        if (gmGate) gm += H * nH * gmV;        // g_proj (output gate)
        gm += nH * gmV * H;                    // out_proj
        return gm;
      }
      case 'gqa':
        return H * H + 2 * (H * kv) + H * H;
      // ---- Memory Attention (arXiv:2609.28399) ----
      // q/k/out bias-free projections + per-layer token-ID memory table
      // (vocab x kv) + per-KV-head RMSNorm gains (kv); no W_V.
      case 'memory': {
        var memVocab = toNum(pick(m, 'dims.vocab_size', 'vocab_size', 50000), 50000);
        return 2 * H * H + H * kv + memVocab * kv + kv;
      }
      // ---- Recurrent / retentive ----
      case 'retnet':
        return 5 * H * H + 2 * H;    // Q,K,V,G,O + GroupNorm(2H)
      case 'ode':
        return 4 * H * H + 2 * H;    // packed QKV + O + norm
      case 'gla': {
        var lr = toNum(pick(m, 'attention.gla.gate_low_rank', 'gla_gate_low_rank', 16), 16);
        return 5 * H * H + (H * lr) + (lr * H + H) + 2 * H; // gk_proj low-rank + norm
      }
      case 'deltanet':
        return 5 * H * H + (H * nH + nH) + 2 * H; // beta_proj + norm
      case 'gated_deltanet':
        return 5 * H * H + 2 * (H * nH + nH) + 2 * H; // alpha+beta + norm
      case 'gated_deltanet2':
        return 5 * H * H + 2 * (H * (H + 1)) + 2 * H + 2 * H; // erase+write (biased) + norm + log_decay_base/delta (channel decay)
      case 'hgrn2':
        return 5 * H * H + H * (H + 1) + 2 * H; // forget_proj (biased) + norm
      case 'fox':
        return 4 * H * H + (H * nH + nH); // f_proj (biased)
      case 'kda':
        return 5 * H * H + (H * nH + nH) + 2 * H + 2 * H; // beta_proj + norm + log_decay_base/delta (channel decay)
      // ---- Fast-weight (Falcon family, arXiv:2608.27763) ----
      // q,k,v,out (4H², bias-free) + 3 depth-wise causal short convs
      // (H·kernel each, no bias, default on) + FalconGates: plasticity
      // proj H·outDim+outDim (outDim = H for the per-column Falcon-2/2A,
      // nH otherwise; skipped when beta_mode=static) and ridge proj
      // H·nH+nH (skipped when lambda_mode=static). No QK-norm weights.
      case 'falcon1':
      case 'falcon1a':
      case 'falcon2':
      case 'falcon2a':
      case 'falcon3':
      case 'falcon3a': {
        var fBeta = String(pick(m, 'attention.falcon.beta_mode', 'falcon_beta_mode', 'ctx_eta') || 'ctx_eta').toLowerCase();
        var fLam = String(pick(m, 'attention.falcon.lambda_mode', 'falcon_lambda_mode', 'ctx') || 'ctx').toLowerCase();
        var fConv = toBool(pick(m, 'attention.falcon.short_conv', 'falcon_short_conv', true), true);
        var fKern = toNum(pick(m, 'attention.falcon.conv_kernel', 'falcon_conv_kernel', 4), 4);
        var outDim = (t === 'falcon2' || t === 'falcon2a') ? H : nH;
        var pF = 4 * H * H;
        if (fConv) pF += 3 * H * fKern;
        if (fBeta === 'ctx_beta' || fBeta === 'ctx_eta') pF += H * outDim + outDim;
        if (fLam === 'ctx') pF += H * nH + nH;
        return pF;
      }
      case 'mamba':
        return H * (H + 1);          // in_proj Linear(H,H) biased
      // ---- Sparse ----
      case 'sparsek':
        return 4 * H * H + (H * H + H) + (H + 1); // score_net MLP (64→64→1 fixed)
      case 'nsa': {
        var bs = toNum(pick(m, 'attention.nsa.block_size', 'nsa_block_size', 128), 128);
        return 4 * H * H + 2 * (bs * hd * hd + hd) + (hd * 3 + 3); // compress + gate
      }
      case 'msa': {
        var idx = toNum(pick(m, 'attention.msa.index_dim', 'msa_index_dim', 64), 64);
        return 2 * H * H + 2 * (H * kv) + H * (nKv * idx) + H * idx; // q,k,v,out + q_idx,k_idx
      }
      case 'sparda': {
        var fd = toNum(pick(m, 'attention.sparda.forecast_dim', 'sparda_forecast_dim', 64), 64);
        return 2 * H * H + 2 * (H * kv) + H * (nKv * fd); // q,k,v + forecast
      }
      case 'lsa':
        // N-LSA adds no parameters: q,o full-width + k,v to KV width.
        return 2 * H * H + 2 * (H * kv);
      // ---- Latent ----
      case 'mla':
      case 'gqla':
        r = toNum(pick(m, 'attention.' + t + '.latent_rank', t + '_latent_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
        return 2 * H * H + 3 * (H * r); // Q,O full + dkv,uk,uv
      case 'mlra': {
        r = toNum(pick(m, 'attention.mlra.latent_rank', 'mlra_latent_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
        var nlh = toNum(pick(m, 'attention.mlra.num_latent_heads', 'mlra_num_latent_heads', 4), 4);
        var sub = Math.floor(r / nlh), subOut = Math.floor(H / nlh);
        return 2 * H * H + H * r + 2 * (nlh * sub * subOut); // Q,O + dkv + per-head up
      }
      case 'mtla':
        r = toNum(pick(m, 'attention.mtla.latent_rank', 'mtla_latent_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
        return 2 * H * H + 3 * (H * r) + (r * r + r); // Q,O + dkv,uk,uv + merge (biased)
      case 'tucker': {
        var qR = toNum(pick(m, 'attention.tucker.query_rank', 'tucker_query_rank', H), H);
        var kR = toNum(pick(m, 'attention.tucker.key_rank', 'tucker_key_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
        var vR = toNum(pick(m, 'attention.tucker.value_rank', 'tucker_value_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
        return (H * qR + qR * H) + (H * kR + kR * H) + (H * vR + vR * H) + H * H; // factor+core per Q,K,V + O
      }
      case 'kpa': {
        var hdK = Math.max(1, Math.floor(H / Math.max(1, nH)));
        var h1K = toNum(pick(m, 'attention.kpa.h1', 'kpa_h1', 0), 0);
        if (!h1K) { h1K = 1; for (var hi = 1; hi <= Math.floor(nH / 2); hi++) { if (nH % hi === 0) h1K = hi; } }
        var h2K = toNum(pick(m, 'attention.kpa.h2', 'kpa_h2', 0), 0) || Math.floor(nH / h1K);
        var d1K = toNum(pick(m, 'attention.kpa.d1', 'kpa_d1', 8), 8);
        if (!d1K || hdK % d1K !== 0) { d1K = 1; for (var di = 1; di <= Math.min(hdK, 8); di++) { if (hdK % di === 0) d1K = di; } }
        var d2K = toNum(pick(m, 'attention.kpa.d2', 'kpa_d2', 0), 0) || Math.floor(hdK / d1K);
        var rqK = toNum(pick(m, 'attention.kpa.query_rank', 'kpa_query_rank', 6), 6);
        var rkK = toNum(pick(m, 'attention.kpa.key_rank', 'kpa_key_rank', 2), 2);
        var rvK = toNum(pick(m, 'attention.kpa.value_rank', 'kpa_value_rank', 2), 2);
        return H * (rqK + rkK + rvK) * (h1K * d1K + h2K * d2K) + H * H; // six factor projections + O
      }
      case 'tpa': {
        var hdT = Math.max(1, Math.floor(H / Math.max(1, nH)));
        var rqT = toNum(pick(m, 'attention.tpa.query_rank', 'tpa_query_rank', 8), 8);
        var rkT = toNum(pick(m, 'attention.tpa.key_rank', 'tpa_key_rank', 2), 2);
        var rvT = toNum(pick(m, 'attention.tpa.value_rank', 'tpa_value_rank', 2), 2);
        return H * (rqT + rkT + rvT) * (nH + hdT) + H * nH * hdT; // six vector-factor projections + O
      }
      case 'mfa': {
        // arXiv:2412.19255 — shared S_q/S_k/S_v (H×C) + per-head Q_c (C×C) and
        // O_c (C×H); MFA-KR replaces S_v with N (C×C) + alpha (C).
        var cM = toNum(pick(m, 'attention.mfa.factor_rank', 'mfa_factor_rank', 128), 128);
        var krM = toBool(pick(m, 'attention.mfa.key_reuse', 'mfa_key_reuse', false), false);
        return (krM ? 2 * H * cM : 3 * H * cM) + nH * cM * cM + nH * cM * H + (krM ? cM * cM + cM : 0);
      }
      case 'gta':
        r = toNum(pick(m, 'attention.gta.value_latent_rank', 'gta_value_latent_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
        return 3 * H * H + 2 * (H * r); // Q,K,O + dv,uv
      case 'cca': {
        r = toNum(pick(m, 'attention.cca.latent_rank', 'cca_latent_rank', Math.max(1, Math.floor(H / 4))), Math.max(1, Math.floor(H / 4)));
        var ncl = toNum(pick(m, 'attention.cca.num_conv_layers', 'cca_num_conv_layers', 2), 2);
        var ks = toNum(pick(m, 'attention.cca.conv_kernel_seq', 'cca_conv_kernel_seq', 4), 4);
        var kc = toNum(pick(m, 'attention.cca.conv_kernel_ch', 'cca_conv_kernel_ch', 3), 3);
        var vs = toBool(pick(m, 'attention.cca.value_shift', 'cca_value_shift', true), true);
        var packed = 2 * r;
        var p = H * packed + (vs ? 2 * (H * Math.floor(r / 2)) : H * r) + r * H;
        if (ncl >= 1) p += packed * ks;              // depthwise conv (groups=packed)
        if (ncl >= 2) p += Math.floor(packed / (2 * nH)) * packed * kc; // grouped conv
        return p + 1;                                 // temp scalar
      }
      case 'ccgqa': {
        var qLat = toNum(pick(m, 'attention.ccgqa.query_latent_rank', 'ccgqa_query_latent_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
        var kvLat = toNum(pick(m, 'attention.ccgqa.kv_latent_rank', 'ccgqa_kv_latent_rank', Math.max(1, Math.floor(H / 8))), Math.max(1, Math.floor(H / 8)));
        var nkv2 = toNum(pick(m, 'attention.ccgqa.num_kv_heads', 'ccgqa_num_kv_heads', Math.max(1, Math.floor(nH / 4))), Math.max(1, Math.floor(nH / 4)));
        var ncl2 = toNum(pick(m, 'attention.ccgqa.num_conv_layers', 'ccgqa_num_conv_layers', 2), 2);
        var ks2 = toNum(pick(m, 'attention.ccgqa.conv_kernel_seq', 'ccgqa_conv_kernel_seq', 4), 4);
        var kc2 = toNum(pick(m, 'attention.ccgqa.conv_kernel_ch', 'ccgqa_conv_kernel_ch', 3), 3);
        var vs2 = toBool(pick(m, 'attention.ccgqa.value_shift', 'ccgqa_value_shift', true), true);
        var packed2 = qLat + kvLat;
        var p2 = H * packed2 + (vs2 ? 2 * (H * Math.floor(kvLat / 2)) : H * kvLat) + qLat * H;
        if (ncl2 >= 1) p2 += packed2 * ks2;
        if (ncl2 >= 2) p2 += Math.floor(packed2 / (nH + nkv2)) * packed2 * kc2;
        return p2 + 1;
      }
      // ---- Probabilistic / field ----
      case 'gma': {
        var K = toNum(pick(m, 'attention.gma.num_components', 'gma_num_components', 8), 8);
        var dr = toNum(pick(m, 'attention.gma.routing_dim', 'gma_routing_dim', hd), hd);
        return 4 * H * H + nH * (2 * K * dr + K); // Q,K,V,O + mu,omega,alpha
      }
      case 'ssog': {
        var R = toNum(pick(m, 'attention.ssog.num_atoms', 'ssog_num_atoms', 4), 4);
        var lookat = toBool(pick(m, 'attention.ssog.lookat', 'ssog_lookat', true), true);
        var p3 = 2 * H * H + nH * 5 * R + 4; // V,O + atoms + temp + 3 gate scalars
        if (lookat) {
          p3 += 2 * ((2 * nH * R) * H + 2 * nH * R); // mu_delta, sigma_delta
          p3 += (nH * R) * H + nH * R;               // lambda_gate
        }
        return p3;
      }
      // ---- Memory ----
      case 'engram': {
        var maxN = toNum(pick(m, 'attention.engram.max_ngram_size', 'engram_max_ngram_size', 3), 3);
        var hpg = toNum(pick(m, 'attention.engram.n_heads_per_ngram', 'engram_n_heads_per_ngram', 4), 4);
        var edh = toNum(pick(m, 'attention.engram.embed_dim_per_head', 'engram_embed_dim_per_head', 32), 32);
        var kern = toNum(pick(m, 'attention.engram.kernel_size', 'engram_kernel_size', 4), 4);
        var V = toNum(pick(m, 'dims.vocab_size', 'vocab_size', 50000), 50000);
        var types = maxN - 1;
        var C = types * hpg * edh;
        var embP = sumEngramPrimes(V, types, hpg) * edh;
        return embP + (C * kern) + (2 * C) + 2 * (C * H) + H * H + 4 * H; // emb + conv + GN + V/K proj + O + 2 LN
      }
      default:
        return 4 * H * H;            // conservative dense default
    }
  }

  // ---- DeepSeek Sparse Attention on MLA (arXiv:2508.02524) ----
  // MLA trunk (q_a RMSNorm, q_b, kv_a with MQA rope, kv_a RMSNorm, kv_b,
  // o_proj; all bias-free) + lightning indexer (wq_b, wk, k_norm, weights)
  // only on the "full" layer of each shared-indexer group (arXiv:2603.12201).
  function dsaParams(m, H, nH, full) {
    var nHd = toNum(pick(m, 'attention.dsa.num_heads', 'dsa_num_heads', nH), nH) || nH;
    var nope = toNum(pick(m, 'attention.dsa.qk_nope_head_dim', 'dsa_qk_nope_head_dim', 128), 128);
    var rope = toNum(pick(m, 'attention.dsa.qk_rope_head_dim', 'dsa_qk_rope_head_dim', 64), 64);
    var vd = toNum(pick(m, 'attention.dsa.v_head_dim', 'dsa_v_head_dim', 128), 128);
    var rkv = toNum(pick(m, 'attention.dsa.latent_rank', 'dsa_latent_rank', Math.max(1, Math.floor(H / 2))), Math.max(1, Math.floor(H / 2)));
    var rq = toNum(pick(m, 'attention.dsa.q_lora_rank', 'dsa_q_lora_rank', Math.max(1, Math.floor(H / 3))), Math.max(1, Math.floor(H / 3)));
    var ni = toNum(pick(m, 'attention.dsa.index_n_heads', 'dsa_index_n_heads', 32), 32);
    var di = toNum(pick(m, 'attention.dsa.index_head_dim', 'dsa_index_head_dim', 128), 128);
    var trunk = H * rq + rq + rq * nHd * (nope + rope)
      + H * (rkv + rope) + rkv
      + rkv * nHd * (nope + vd)
      + nHd * vd * H;
    if (!full) return trunk;
    return trunk + (rq * ni * di + H * di + 2 * di + H * ni);
  }

  function normParams(normType, H) {
    switch (normType) {
      case 'layer_norm': return 2 * H;
      case 'dynamic_tanh': return 2 * H;
      case 'derf': return 2 * H + 2;   // α, β scalars + γ, s? → 2H+2
      case 'rms_norm': return H;
      case 'prms_norm': return H;
      case 'flash_norm': return 0;
      default: return 2 * H;
    }
  }

  function peParams(m, H, nH) {
    var pe = String(pick(m, 'positional_encoding', 'positional_encoding', 'rope') || 'rope').toLowerCase();
    var pep = getDeep(m, 'positional_encoding_parameters') || {};
    switch (pe) {
      case 'rope':
      case 'hope':
      case 'nope':
      case 'alibi':
      case 'sinusoidal_absolute':
      case 'sinusoidal_rotary':
        break;
      case 'bam':
        return 2 * nH + (toBool(pick(m, 'positional_encoding_parameters.bam.learn_mu', 'bam_learn_mu', false), false) ? nH : 0);
      case 'pape':
      case 'pape_efficient': {
        var nPar = toNum(getDeep(pep, 'pape.num_parabolas') !== undefined ? getDeep(pep, 'pape.num_parabolas') : pick(m, 'pape_num_parabolas', 'pape_num_parabolas', 4), 4);
        var nPos = toNum(getDeep(pep, 'pape.num_positions') !== undefined ? getDeep(pep, 'pape.num_positions') : pick(m, 'pape_num_positions', 'pape_num_positions', 1), 1);
        return (nH * nPar * nPos) + H * (2 * nH * nPar);
      }
      case 'pape_ri':
        return H * nH;                // a = Linear(H → nH)
      case 'learned_absolute':
        return toNum(pick(m, 'positional_encoding_parameters.learned.max_len', 'learned_max_len', 512), 512) * H;
      default:
        break;
    }
    return 0;
  }

  function ffnBodyParams(H, fH, fA) {
    var isGlu = /swiglu|geglu|reglu|situ/i.test(String(fA || ''));
    return isGlu ? 3 * H * fH
                 : 2 * H * fH + fH + H; // up(+bias) + down(+bias)
  }

  function mhcBlockParams(H, n) {
    var inDim = n * H, outDim = n * n + 2 * n;
    return inDim * outDim + outDim + 3; // proj + bias + α_pre,α_post,α_res
  }

  function hyperloopLoopParams(H, n, rp) {
    // Hyperloop (arXiv:2604.21254): per-loop {W_l, b_l, α_pre, α_post, [α_res], e_l}.
    // outDim: diagonal → 3n, sinkhorn → n²+2n, identity → 2n (no α_res head).
    var outDim = rp === 'sinkhorn' ? n * n + 2 * n
               : rp === 'identity' ? 2 * n
               : 3 * n;
    var alphas = rp === 'identity' ? 2 : 3;
    return n * H * outDim + outDim + alphas + H; // proj + bias + αs + e_l
  }

  function estimate(config) {
    if (!config || config.base_model) {
      return { total: -1, breakdown: {}, note: 'Base model — parameter count unknown.' };
    }
    var m = config.model || {};
    var isVit = config.model_class === 'frankenstein_vit';
    var isAudio = config.model_class === 'frankenstein_audio';
    var isDecoder = config.model_class === 'frankenstein_text_decoder';
    var aud = config.audio || {};

    // dims — defaults mirror FrankensteinModelConfig dataclass defaults.
    var V = toNum(pick(m, 'dims.vocab_size', 'vocab_size', 50000), 50000);
    var H = toNum(pick(m, 'dims.hidden_size', 'hidden_size', 2048), 2048);
    var nL = toNum(pick(m, 'dims.num_layers', 'num_layers', 12), 12);
    var nH = toNum(pick(m, 'dims.num_heads', 'num_heads', 16), 16);
    var nKv = toNum(pick(m, 'dims.num_kv_heads', 'num_kv_heads', 1), 1);
    var loops = toNum(pick(m, 'dims.num_loops', 'num_loops', 2), 2);
    var pat = pick(m, 'dims.layer_pattern', 'layer_pattern', ['standard']);
    if (typeof pat === 'string') pat = [pat];

    var normType = pick(m, 'norm.type', 'norm_type', 'dynamic_tanh');
    var fH = toNum(pick(m, 'ffn.hidden_size', 'ffn_hidden_size', H * 2), H * 2);
    var fA = String(pick(m, 'ffn.activation', 'ffn_activation', 'silu') || 'silu');
    var moe = toBool(pick(m, 'moe.enabled', 'use_moe', true), true);
    var nE = toNum(pick(m, 'moe.num_experts', 'num_experts', 8), 8);
    // MoE anatomy (src/schema/_model/_moe.yaml): routed expert width differs
    // from the dense FFN width, and shared / latent branches add parameters.
    var moeDense = toNum(pick(m, 'moe.layout.dense_layers', 'moe_dense_layers', 0), 0);
    var moeFreq = Math.max(1, toNum(pick(m, 'moe.layout.every_n_layers', 'moe_layer_frequency', 1), 1));
    var expertH = toNum(pick(m, 'moe.expert_hidden_size', 'moe_expert_hidden_size', fH), fH);
    var latentOn = toBool(pick(m, 'moe.latent.enabled', 'moe_latent_enabled', false), false);
    var latentDim = toNum(pick(m, 'moe.latent.dim', 'moe_latent_dim', H), H);
    var latentNorm = toBool(pick(m, 'moe.latent.norm_before_up_proj', 'moe_latent_norm_before_up_proj', false), false);
    var sharedN = toNum(pick(m, 'moe.shared.count', 'moe_shared_experts_count', 0), 0);
    var sharedH = toNum(pick(m, 'moe.shared.hidden_size', 'moe_shared_expert_hidden_size', expertH), expertH);
    var sharedGate = String(pick(m, 'moe.shared.gate', 'moe_shared_expert_gate', 'none') || 'none').toLowerCase();
    var mod = toBool(pick(m, 'mixture_of_depths.enabled', 'use_mixture_of_depths', false), false);
    var mhcEnabled = toBool(pick(m, 'mhc.enabled', 'use_mhc', false), false);
    var mhcN = toNum(pick(m, 'mhc.expansion_rate', 'mhc_expansion_rate', 4), 4);
    var hyperloop = toBool(pick(m, 'mhc.hyperloop', 'mhc_hyperloop', false), false);
    var hlBegin = toNum(pick(m, 'mhc.hyperloop_begin_layers', 'mhc_hyperloop_begin_layers', 0), 0);
    var hlEnd = toNum(pick(m, 'mhc.hyperloop_end_layers', 'mhc_hyperloop_end_layers', 0), 0);
    var hlRp = String(pick(m, 'mhc.hyperloop_res_parameterization', 'mhc_hyperloop_res_parameterization', 'diagonal') || 'diagonal').toLowerCase();
    var loopBegin = toNum(pick(m, 'loop.begin_layers', 'loop_begin_layers', 0), 0);
    var loopEnd = toNum(pick(m, 'loop.end_layers', 'loop_end_layers', 0), 0);
    if (hyperloop) { loopBegin = hlBegin; loopEnd = hlEnd; }
    var dampGates = toBool(pick(m, 'loop.damp_gates', 'loop_damp_gates', false), false);
    var dsaGroup = Math.max(1, toNum(pick(m, 'attention.dsa.indexer_group_size', 'dsa_indexer_group_size', 1), 1));
    var resType = String(pick(m, 'residuals.type', 'residual_type', 'standard') || 'standard').toLowerCase();
    var nBlocks = toNum(pick(m, 'residuals.block_attn.num_blocks', 'block_attn_num_blocks', 8), 8);

    var fact = toBool(pick(m, 'embedding.factorized.enabled', 'use_factorized_embedding', false), false);
    var fD = toNum(pick(m, 'embedding.factorized.dim', 'factorized_embedding_dim', 128), 128);
    var dyn = toBool(pick(m, 'embedding.dynamic.enabled', 'use_dynamic_embedding', false), false);
    var conv = toBool(pick(m, 'embedding.conv.enabled', 'use_embedding_conv', true), true);
    var cK = toNum(pick(m, 'embedding.conv.kernel', 'embedding_conv_kernel', 3), 3);
    var bitnetOn = toBool(pick(m, 'bitnet.enabled', 'use_bitnet', true), true);

    var expanded = [];
    for (var i = 0; i < nL; i++) expanded.push(pat[i % pat.length] || 'standard');

    // ---- Embedding / patch embedding ----
    var emb = 0;
    var img = config.image || {};
    var patch = toNum(img.patch_size, 16);
    var inCh = toNum(img.in_channels, 3);
    var imgH = toNum(getDeep(img, 'image_size.height') !== undefined ? getDeep(img, 'image_size.height') : img.image_height, 224);
    var imgW = toNum(getDeep(img, 'image_size.width') !== undefined ? getDeep(img, 'image_size.width') : img.image_width, 224);
    if (isVit) {
      emb = patch * patch * inCh * H + H; // Conv2d patch embedding (+bias)
    } else if (isAudio) {
      // AudioFrontend (src/model/frankenstein_audio.py): log-mel / log-power
      // spectrogram features or a raw multichannel 1-D signal, then two
      // stride-2 convolutions (4× time reduction) and a Linear projection.
      var aFeat = String(aud.feature || 'logmel').toLowerCase();
      var aCh = toNum(aud.conv_channels, 32);
      if (aFeat === 'raw') {
        var aIn = toNum(aud.in_channels, 1);
        emb = (aCh * aIn * 3 + aCh)        // Conv1d(in→C, k=3, s=2, p=1) + bias
            + (aCh * aCh * 3 + aCh)        // Conv1d(C→C, k=3, s=2, p=1) + bias
            + (aCh * H + H);               // Linear(C→H) + bias
      } else {
        var aNfft = toNum(aud.n_fft, 400);
        var aFreq = aFeat === 'spectrogram' ? Math.floor(aNfft / 2) + 1
                                            : toNum(aud.n_mels, 80);
        // Two stride-2 Conv2d(k=3, p=1): f' = (f + 1) // 2, twice.
        var aFreq2 = Math.floor((Math.floor((aFreq + 1) / 2) + 1) / 2);
        emb = (aCh * 1 * 9 + aCh)         // Conv2d(1→C, k=3, s=2, p=1) + bias
            + (aCh * aCh * 9 + aCh)       // Conv2d(C→C, k=3, s=2, p=1) + bias
            + (aCh * aFreq2 * H + H);     // Linear(C·F'→H) + bias
      }
    } else if (dyn) {
      // EELBERT (arXiv:2310.20144): no trainable input lookup table — the
      // computed hash table is a non-persistent buffer. The optional Conv1d
      // operates over the H-wide stream.
      if (conv) emb += cK * H * H + H;
    } else if (fact) {
      emb = V * fD;
      if (conv) emb += cK * fD * fD + fD; // depthwise Conv1d
      emb += fD * H;                      // projection (bias=False)
    } else {
      emb = V * H;
    }

    // ---- Per-layer sums ----
    var normPer = normParams(normType, H);
    var ffnPer = ffnBodyParams(H, fH, fA);
    // LatentMoE experts run in the latent space; shared experts stay at H.
    var expertInner = latentOn ? latentDim : H;
    var expertPer = ffnBodyParams(expertInner, expertH, fA);
    var sharedPer = ffnBodyParams(H, sharedH, fA);
    var pAttn = 0, pFfn = 0, pNorm = 0, pMhc = 0, pRouter = 0;
    var dsaRun = 0;                      // consecutive dsa layers in the segment
    var coreStart = Math.max(0, nL - loopEnd);
    for (var li = 0; li < nL; li++) {
      if (li === loopBegin || li === coreStart) dsaRun = 0; // new loop cycle context
      var layerT = expanded[li];
      if (layerT === 'dsa') {
        var full = dsaGroup <= 1 || (dsaRun % dsaGroup === 0);
        pAttn += dsaParams(m, H, nH, full);
        dsaRun += 1;
      } else {
        dsaRun = 0;
        pAttn += mixerParams(layerT, m, H, nH, nKv, fH, normType, bitnetOn);
      }
      var isMoeLayer = moe && li >= moeDense && ((li - moeDense) % moeFreq === 0);
      if (isMoeLayer) {
        pFfn += nE * expertPer;          // routed experts
        pFfn += sharedN * sharedPer;     // always-on shared experts
        if (latentOn) {
          pFfn += 2 * H * latentDim;     // down + up projections (bias=False)
          if (latentNorm) pFfn += latentDim; // RMSNorm before up-projection
        }
        pRouter += H * nE;               // router (bias=False)
        if (sharedN > 0 && sharedGate === 'sigmoid') pRouter += H + 1; // gate
      } else {
        pFfn += ffnPer;                  // dense FFN
      }
      pNorm += normPer * 2;              // norm1 + norm2 (flash: 0 each)
      if (mhcEnabled && !hyperloop) pMhc += 2 * mhcBlockParams(H, mhcN); // attn + ffn blocks
      if (mod) pRouter += H;             // depth_router (bias=False)
    }
    pNorm += normPer;                    // final_norm
    if (mhcEnabled && !hyperloop) {
      pMhc += (mhcN * H) * H + mhcN * H + H * (mhcN * H) + H; // encoder in/out projections
    } else if (mhcEnabled && hyperloop) {
      pMhc += loops * hyperloopLoopParams(H, mhcN, hlRp);     // per-loop {W,b,α,e_l}
    }

    // ---- Positional encoding ----
    var pPos = peParams(m, H, nH);
    if (isVit) {
      var peT = String(img.pos_embedding_type || 'learned_1d').toLowerCase();
      if (peT === 'learned_1d' || peT === 'learned_absolute') pPos = 512 * H;
      else if (peT === 'sinusoidal_absolute') pPos = 0;
      else pPos = 0;
      if (toBool(img.cls_token, true) && String(img.pooling_mode || 'cls') === 'cls') pPos += H; // cls token
      pPos += H; // mask token (always allocated)
    }
    if (isAudio && String(aud.pooling_mode || 'cls') === 'cls') pPos += H; // learned [CLS] token
    var ssmax = toBool(pick(m, 'ssmax.enabled', 'use_ssmax', false), false);
    if (ssmax) pPos += nH;               // per-head Scalable Softmax scale

    // ---- Residual module (AttnRes) ----
    var pRes = 0;
    var logical = nL + (loops - 1) * (nL - loopBegin - loopEnd);
    if (resType === 'full_attn') pRes = logical * H;
    else if (resType === 'block_attn') pRes = nBlocks * H;
    if (dampGates && loops >= 2) pRes += loops * H * (H + 1); // loop_damp_gates

    // ---- Heads ----
    var head = 0;
    if (isVit) {
      var nCls = toNum(img.num_classes, 1000);
      var nSeg = toNum(img.num_seg_classes, 21);
      var predTarget = String(img.prediction_target || 'mean_color_3bit');
      var predDim = predTarget === 'mean_color_3bit' ? 512
                  : predTarget === 'downsampled_3bit' ? 16 * 512
                  : patch * patch * inCh;
      head = (H * nCls + nCls) + (H * predDim + predDim) + (H * nSeg + nSeg);
      var scale = patch;                 // ViTDet upsampler (4× stages for P=16)
      while (scale > 1) {
        head += (H * H * 2 * 2 + H) + (H * 3 * 3 + H); // ConvTranspose + depthwise Conv
        scale = Math.floor(scale / 2);
      }
    } else if (isAudio) {
      // FrankensteinAudio heads: CTC / vocabulary projection over the frames
      // (BitLinear → bias=False under BitNet), the always-built
      // audio_classification_head (nn.Linear), and — when the ASR loss is
      // `transducer` — the RNN-Transducer prediction + joint networks.
      var asrCfg = (config.training || {}).asr || {};
      var aLossSrc = asrCfg.loss !== undefined ? asrCfg.loss
                    : (aud.asr_loss !== undefined ? aud.asr_loss : 'ctc');
      var aLoss = String(aLossSrc).toLowerCase();
      var aNcls = toNum(aud.num_classes, 1000);
      head = H * V + (bitnetOn ? 0 : V);            // CTC / vocab projection
      head += H * aNcls + aNcls;                    // audio_classification_head
      if (aLoss === 'transducer') {
        var aHd = toNum(aud.asr_decoder_dim, 320);
        var aNl = toNum(aud.asr_decoder_layers, 1);
        head += V * aHd;                            // target-label embedding
        head += aNl * (8 * aHd * aHd + 8 * aHd);     // LSTM: ih+hh weights, ih+hh biases
        head += (H + aHd) * H + H;                  // joint_in (H+Hd → H) + bias
        head += H * V + V;                          // joint_out (H → V) + bias
      }
    } else {
      head = H * V + V;                  // LM/MLM head (bias=True, untied)
      var clsH = toBool(pick(m, 'classification_head.enabled', 'classification_head', false), false);
      var nLabels = toNum(pick(m, 'classification_head.num_labels', 'num_labels', 10), 10);
      if (clsH) head += H * nLabels + nLabels;
    }
    // decoder == encoder backbone; loops reuse weights (params counted once)

    var total = emb + pPos + pAttn + pFfn + pNorm + head + pMhc + pRouter + pRes;

    var notes = [];
    if (moe) notes.push('MoE: ' + nE + ' experts, width ' + expertH + (latentOn ? ', latent ' + latentDim : '') + (sharedN ? ', ' + sharedN + ' shared' : ''));
    if (dyn) notes.push('dynamic embeddings (EELBERT): no input table');
    if (loops > 1) notes.push(loops + ' loops (weights reused)');
    if (loopBegin || loopEnd) notes.push('Loop ' + loopBegin + 'L/' + (nL - loopBegin - loopEnd) + 'Lx' + loops + '/' + loopEnd + 'L' + (dampGates ? ', damp gates' : ''));
    else if (dampGates) notes.push('damp gates');
    if (mhcEnabled && hyperloop) notes.push('Hyperloop ' + (hlBegin || hlEnd ? hlBegin + 'L→' + (nL - hlBegin - hlEnd) + 'L(x' + loops + ')→' + hlEnd + 'L' : 'x' + loops) + ', n=' + mhcN + ', H^res=' + hlRp);
    else if (mhcEnabled) notes.push('mHC n=' + mhcN);
    if (resType !== 'standard') notes.push('residual: ' + resType);

    return {
      total: total,
      breakdown: {
        embeddings: emb,
        pos: pPos,
        attention: pAttn,
        ffn: pFfn,
        norm: pNorm,
        head: head,
        mhc: pMhc,
        router: pRouter,
        residual: pRes
      },
      note: notes.join('; ')
    };
  }

  return { estimate: estimate, format: format };
})();
