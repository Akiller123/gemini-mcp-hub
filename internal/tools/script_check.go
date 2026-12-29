package tools

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const maxCheckBytes = 64 << 10

// Decode a single unambiguous value. Keep the number spelling so two large
// integers cannot pass by rounding to the same float64.
func decodeCheck(data []byte) (any, error) {
	if len(data) > maxCheckBytes || !utf8.Valid(data) {
		return nil, errors.New("expected UTF-8 JSON of at most 64 KiB")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var value func(int) (any, error)
	value = func(depth int) (any, error) {
		if depth > 64 {
			return nil, errors.New("JSON depth exceeds 64")
		}
		tok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		switch tok {
		case json.Delim('{'):
			obj := map[string]any{}
			for dec.More() {
				token, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := token.(string)
				if !ok {
					return nil, errors.New("invalid JSON key")
				}
				if _, ok := obj[key]; ok {
					return nil, errors.New("duplicate JSON key")
				}
				obj[key], err = value(depth + 1)
				if err != nil {
					return nil, err
				}
			}
			_, err = dec.Token()
			return obj, err
		case json.Delim('['):
			arr := []any{}
			for dec.More() {
				item, err := value(depth + 1)
				if err != nil {
					return nil, err
				}
				arr = append(arr, item)
			}
			_, err = dec.Token()
			return arr, err
		default:
			return tok, nil
		}
	}
	v, err := value(0)
	if err != nil {
		return nil, err
	}
	if _, err = dec.Token(); err != io.EOF {
		return nil, errors.New("stdout must contain one JSON value only")
	}
	return v, nil
}

func firstDifference(path string, want, got any) map[string]any {
	preview := func(v any) string {
		raw, _ := json.Marshal(v)
		return truncateHeadRunes(string(raw), 180, "…")
	}
	diff := func(a, b string) map[string]any { return map[string]any{"path": path, "expected": a, "actual": b} }
	switch x := want.(type) {
	case []any:
		if y, ok := got.([]any); ok {
			for i := 0; i < len(x) && i < len(y); i++ {
				if d := firstDifference(path+"["+strconv.Itoa(i)+"]", x[i], y[i]); d != nil {
					return d
				}
			}
			if len(x) == len(y) {
				return nil
			}
			return diff(fmt.Sprintf("length %d", len(x)), fmt.Sprintf("length %d", len(y)))
		}
	case map[string]any:
		if y, ok := got.(map[string]any); ok {
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			for k := range y {
				if _, ok := x[k]; !ok {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys)
			for _, k := range keys {
				a, left := x[k]
				b, right := y[k]
				child := path + "[" + strconv.Quote(truncateHeadRunes(k, 50, "…")) + "]"
				if !left || !right {
					path = child
					if !left {
						return diff("(absent)", preview(b))
					}
					return diff(preview(a), "(absent)")
				}
				if d := firstDifference(child, a, b); d != nil {
					return d
				}
			}
			return nil
		}
	default:
		if want == got {
			return nil
		}
	}
	return diff(preview(want), preview(got))
}

// The caller holds the job lock. Compare the original stdout before any display
// truncation. Job polling reads the same verdict without re-executing code.
func scriptVerifier(args map[string]any) (func(*shellJob), error) {
	raw, present := args["expected_json"]
	if !present {
		return nil, nil
	}
	text, ok := raw.(string)
	if !ok || strings.TrimSpace(text) == "" {
		return nil, errors.New("expected_json must be a JSON-encoded string, e.g. \"[3,1,2]\"")
	}
	want, err := decodeCheck([]byte(text))
	if err != nil {
		return nil, fmt.Errorf("invalid expected_json, script not started: %w", err)
	}
	return func(j *shellJob) {
		if j.status != "done" {
			return
		}
		actual, err := decodeCheck(j.stdout.Bytes())
		if err != nil {
			j.checkProblem = map[string]any{"reason": err.Error()}
		} else {
			j.checkProblem = firstDifference("$", want, actual)
		}
		if j.checkProblem != nil {
			j.status = "failed"
		}
	}, nil
}
