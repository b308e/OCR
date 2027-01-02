"""Vergleichstest Teil 2 + Auswertung: Tintenfuchs-CRNN (LESUNG/Tintenfuchs_0.05.pth)
gegen scripts/vergleich_tesseract.json (vorher node scripts/vergleich_tesseract.mjs laufen lassen).
usage: python scripts/vergleich_tintenfuchs.py
Architektur aus den Gewichten rekonstruiert (CRNN: ConvNet 32/64/128/128/256/256/256,
Pools (2,2),(2,2),(2,1),(2,1), 2x BiLSTM 256 + Linear, Prediction 352).
Vorverarbeitung: Grau, Hoehe 40, Breite proportional, bilinear, Werte [-1,1].
Zeichensatz: 0=Blank, 1..95 ASCII ab 32, 96..351 Unicode ab 192.
"""
import json, os, re, sys
import numpy as np
import torch
import torch.nn as nn
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class SeqBlock(nn.Module):
    def __init__(self):
        super().__init__()
        self.rnn = nn.LSTM(256, 256, 1, bidirectional=True, batch_first=True)
        self.linear = nn.Linear(512, 256)

    def forward(self, x):
        x, _ = self.rnn(x)
        return self.linear(x)


class CRNN(nn.Module):
    def __init__(self):
        super().__init__()
        def C(i, o, k=3, p=1, bias=True):
            return nn.Conv2d(i, o, k, 1, p, bias=bias)
        P = lambda k, s: nn.MaxPool2d(k, s)  # noqa: E731
        fe = nn.ModuleDict()
        fe.ConvNet = nn.Sequential(
            C(1, 32), nn.ReLU(True), P((2, 2), (2, 2)),
            C(32, 64), nn.ReLU(True), P((2, 2), (2, 2)),
            C(64, 128), nn.ReLU(True),
            C(128, 128), nn.ReLU(True), P((2, 1), (2, 1)),
            C(128, 256, bias=False), nn.BatchNorm2d(256), nn.ReLU(True),
            C(256, 256, bias=False), nn.BatchNorm2d(256), nn.ReLU(True), P((2, 1), (2, 1)),
            C(256, 256, k=2, p=0), nn.ReLU(True),
        )
        self.FeatureExtraction = fe
        self.SequenceModeling = nn.Sequential(SeqBlock(), SeqBlock())
        self.Prediction = nn.Linear(256, 352)

    def forward(self, x):
        x = self.FeatureExtraction.ConvNet(x)
        x = x.squeeze(2).permute(0, 2, 1)
        x = self.SequenceModeling(x)
        return self.Prediction(x)


def char_of(idx):
    if idx <= 0:
        return ''
    return chr(idx + 31) if idx <= 95 else chr(idx + 96)


def load_line(path):
    im = Image.open(path).convert('L')
    w = max(16, round(im.width * 40 / im.height))
    im = im.resize((w, 40), Image.BILINEAR)
    a = np.asarray(im, dtype='float32') / 255.0 * 2 - 1
    return torch.from_numpy(np.ascontiguousarray(a)).unsqueeze(0).unsqueeze(0)


def lev(a, b):
    m = [[0] * (len(b) + 1) for _ in range(len(a) + 1)]
    for i in range(len(a) + 1):
        m[i][0] = i
    for j in range(len(b) + 1):
        m[0][j] = j
    for i in range(1, len(a) + 1):
        for j in range(1, len(b) + 1):
            m[i][j] = min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] != b[j - 1]))
    return m[-1][-1]


def main():
    gt = json.load(open(os.path.join(ROOT, 'scripts', 'vergleich_gt.json'), encoding='utf-8'))
    tess_path = os.path.join(ROOT, 'scripts', 'vergleich_tesseract.json')
    tess = json.load(open(tess_path, encoding='utf-8')) if os.path.exists(tess_path) else {}
    model = CRNN()
    model.load_state_dict(torch.load(os.path.join(ROOT, 'LESUNG', 'Tintenfuchs_0.05.pth'),
                                     map_location='cpu', weights_only=True))
    model.eval()
    tf = {}
    with torch.no_grad():
        for key in sorted(gt):
            logits = model(load_line(os.path.join(ROOT, 'LESUNG', 'adr_bauFalse', key + '.png')))[0]
            out, prev = '', None
            for idx in logits.argmax(-1).tolist():
                if idx != prev and idx != 0:
                    out += char_of(idx)
                prev = idx
            tf[key] = out.strip()

    def stats(name, res):
        tot = err = exact = 0
        plz_tot = plz_ok = 0
        for k, g in gt.items():
            r = res.get(k, '')
            err += lev(r, g); tot += len(g); exact += (r == g)
            m = re.search(r'\b\d{5}\b', g)
            if m:
                plz_tot += 1
                plz_ok += (m.group(0) in r)
        print(f"{name}: CER={err/tot:.1%}  exakt={exact}/{len(gt)}  PLZ korrekt={plz_ok}/{plz_tot}")
        return err / tot

    print(f"{'Nr':<6}{'Tintenfuchs':<34}{'Tesseract (verbaut)':<34}Soll")
    for k in sorted(gt):
        print(f"{k:<6}{tf[k][:32]:<34}{tess.get(k, '')[:32]:<34}{gt[k]}")
    stats('Tintenfuchs', tf)
    if tess:
        stats('Tesseract', tess)
    json.dump(tf, open(os.path.join(ROOT, 'scripts', 'vergleich_tintenfuchs.json'), 'w'),
              ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()
