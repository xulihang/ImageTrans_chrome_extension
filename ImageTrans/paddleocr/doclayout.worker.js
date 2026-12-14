// PP-DocLayoutV3 inference worker (ported from online-image-translator).
//
// Layout analysis runs in its own worker with its own ONNX Runtime instance:
// if the WebGPU EP cannot run the model (e.g. the MaxPool with ceil_mode
// throws) it leaves that ORT instance unusable. Keeping it in a worker means
// the main thread's ORT sessions (PaddleOCR) are not affected, so the
// detector can try WebGPU and still fall back to WASM safely.
//
// Messages:
//   { type: 'init', scripts, wasmPaths, backend, modelBuffer, modelUrl }
//     -> { type: 'ready' }
//   { type: 'run', data, dims } -> { type: 'result', logits, logitsDims, boxes, boxesDims, orderRanks }
// Errors reply with { type: 'error', message }.
//
// The model buffer is normally handed over by the page, which downloaded it
// (through the extension's background worker, which caches it). Without it,
// the worker fetches modelUrl (an http URL: the worker may not be able to
// read extension URLs when sandboxed).

/* global importScripts, ort */
let session = null;
let inputName = null;

function disposeOutputs(outputs) {
  const seen = [];
  for (const name in outputs) {
    const tensor = outputs[name];
    if (tensor && tensor.dispose && seen.indexOf(tensor) === -1) {
      seen.push(tensor);
      tensor.dispose();
    }
  }
}

function sigmoid(value) {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exponential = Math.exp(value);
  return exponential / (1 + exponential);
}

// order_logits[q][r] is the model's vote that query q comes before query r.
// The SDK turns those pairwise votes into one reading-order rank per query.
function readingOrderRanks(orderLogits, queries) {
  const votes = new Float64Array(queries);
  for (let query = 0; query < queries; query++) {
    let vote = 0;
    for (let previous = 0; previous < query; previous++) {
      vote += sigmoid(orderLogits[previous * queries + query]);
    }
    for (let next = query + 1; next < queries; next++) {
      vote += 1 - sigmoid(orderLogits[query * queries + next]);
    }
    votes[query] = vote;
  }

  const pointers = [];
  for (let query = 0; query < queries; query++) pointers.push(query);
  pointers.sort(function(left, right) {
    return votes[left] - votes[right] || left - right;
  });

  const ranks = new Int32Array(queries);
  for (let rank = 0; rank < pointers.length; rank++) ranks[pointers[rank]] = rank;
  return ranks;
}

self.onmessage = async function(e) {
  const msg = e.data || {};
  try {
    if (msg.type === 'init') {
      let lastError = null;
      let loaded = false;
      for (const url of msg.scripts) {
        try {
          importScripts(url);
          loaded = true;
          break;
        } catch (err) {
          lastError = err;
        }
      }
      if (!loaded) throw lastError || new Error('Failed to load ONNX Runtime');

      self.ort.env.wasm.wasmPaths = msg.wasmPaths;
      // Pick a model source the worker can read: the buffer handed over by
      // the page, or (when the page could not download it) the URL itself,
      // which may be in the worker's own extension origin or on the network.
      let modelInput = msg.modelBuffer;
      if (!modelInput && msg.modelUrl) {
        try {
          const resp = await fetch(msg.modelUrl);
          if (resp.ok) modelInput = await resp.arrayBuffer();
        } catch (err) { /* fall through */ }
      }
      if (!modelInput) throw new Error('Layout model is not available');

      session = await self.ort.InferenceSession.create(modelInput, {
        executionProviders: msg.backend === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'],
        graphOptimizationLevel: 'all'
      });
      inputName = session.inputNames[0];
      self.postMessage({ type: 'ready' });
      return;
    }

    if (msg.type === 'run') {
      if (!session) throw new Error('Layout session is not initialized');
      const input = new self.ort.Tensor('float32', msg.data, msg.dims);
      const feeds = {};
      feeds[inputName] = input;

      let outputs;
      try {
        outputs = await session.run(feeds);
      } finally {
        if (input.dispose) input.dispose();
      }

      const logits = outputs.logits || outputs[session.outputNames[0]];
      const boxes = outputs.pred_boxes || outputs[session.outputNames[1]];
      const orderLogits = outputs.order_logits || outputs[session.outputNames[2]];
      if (!logits || !boxes) throw new Error('Layout model outputs are missing');

      const result = {
        type: 'result',
        logits: logits.data.slice(),
        logitsDims: Array.prototype.slice.call(logits.dims),
        boxes: boxes.data.slice(),
        boxesDims: Array.prototype.slice.call(boxes.dims),
        orderRanks: orderLogits ? readingOrderRanks(orderLogits.data, orderLogits.dims[1]) : null
      };
      disposeOutputs(outputs);
      const transfer = [result.logits.buffer, result.boxes.buffer];
      if (result.orderRanks) transfer.push(result.orderRanks.buffer);
      self.postMessage(result, transfer);
      return;
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
