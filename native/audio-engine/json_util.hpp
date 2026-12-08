#pragma once

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iomanip>
#include <limits>
#include <locale>
#include <map>
#include <sstream>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace mousa::json {

struct Value;
using Object = std::map<std::string, Value>;
using Array = std::vector<Value>;

struct Value {
  std::variant<std::nullptr_t, bool, double, std::string, Array, Object> data = nullptr;

  bool isNull() const noexcept { return std::holds_alternative<std::nullptr_t>(data); }
  bool isBool() const noexcept { return std::holds_alternative<bool>(data); }
  bool isNumber() const noexcept { return std::holds_alternative<double>(data); }
  bool isString() const noexcept { return std::holds_alternative<std::string>(data); }
  bool isArray() const noexcept { return std::holds_alternative<Array>(data); }
  bool isObject() const noexcept { return std::holds_alternative<Object>(data); }

  bool asBool(bool def = false) const noexcept { return isBool() ? std::get<bool>(data) : def; }
  double asDouble(double def = 0.0) const noexcept {
    if (!isNumber()) return def;
    const double v = std::get<double>(data);
    return std::isfinite(v) ? v : def;
  }
  int64_t asInt64(int64_t def = 0) const noexcept {
    if (!isNumber()) return def;
    const double v = std::get<double>(data);
    if (!std::isfinite(v)) return def;
    constexpr double kMinI64 = -9223372036854775808.0;
    constexpr double kMaxI64 = 9223372036854774784.0; // largest double strictly <= INT64_MAX
    if (v <= kMinI64) return std::numeric_limits<int64_t>::min();
    if (v >= kMaxI64) return std::numeric_limits<int64_t>::max();
    return static_cast<int64_t>(std::llround(v));
  }
  std::string asString(const std::string& def = {}) const { return isString() ? std::get<std::string>(data) : def; }
  const Array& asArray() const {
    static const Array kEmpty;
    return isArray() ? std::get<Array>(data) : kEmpty;
  }
  const Object& asObject() const {
    static const Object kEmpty;
    return isObject() ? std::get<Object>(data) : kEmpty;
  }

  const Value* get(const std::string& key) const {
    if (!isObject()) return nullptr;
    const auto& obj = std::get<Object>(data);
    auto it = obj.find(key);
    return it == obj.end() ? nullptr : &it->second;
  }
};

class Parser {
 public:
  explicit Parser(std::string_view s) : s_(s) {}

  bool parse(Value& out) {
    skipWs();
    if (!parseValue(out, 0)) return false;
    skipWs();
    return pos_ == s_.size();
  }

 private:
  void skipWs() {
    while (pos_ < s_.size() &&
           (s_[pos_] == ' ' || s_[pos_] == '\t' || s_[pos_] == '\r' || s_[pos_] == '\n')) {
      ++pos_;
    }
  }

  bool parseValue(Value& out, int depth) {
    if (depth > 32) return false;
    skipWs();
    if (pos_ >= s_.size()) return false;
    char c = s_[pos_];
    if (c == '{') return parseObject(out, depth + 1);
    if (c == '[') return parseArray(out, depth + 1);
    if (c == '"') {
      std::string str;
      if (!parseString(str)) return false;
      out.data = std::move(str);
      return true;
    }
    if (c == 't' && s_.compare(pos_, 4, "true") == 0) {
      pos_ += 4;
      out.data = true;
      return true;
    }
    if (c == 'f' && s_.compare(pos_, 5, "false") == 0) {
      pos_ += 5;
      out.data = false;
      return true;
    }
    if (c == 'n' && s_.compare(pos_, 4, "null") == 0) {
      pos_ += 4;
      out.data = nullptr;
      return true;
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
      return parseNumber(out);
    }
    return false;
  }

  bool readHex4(uint32_t& code) {
    if (pos_ + 4 > s_.size()) return false;
    code = 0;
    for (int i = 0; i < 4; ++i) {
      const char h = s_[pos_++];
      code <<= 4;
      if (h >= '0' && h <= '9') code |= static_cast<uint32_t>(h - '0');
      else if (h >= 'a' && h <= 'f') code |= static_cast<uint32_t>(h - 'a' + 10);
      else if (h >= 'A' && h <= 'F') code |= static_cast<uint32_t>(h - 'A' + 10);
      else return false;
    }
    return true;
  }

  static void appendUtf8(std::string& out, uint32_t cp) {
    if (cp < 0x80) {
      out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800) {
      out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp < 0x10000) {
      out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else {
      out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
  }

  bool parseString(std::string& out) {
    if (pos_ >= s_.size() || s_[pos_] != '"') return false;
    ++pos_;
    out.clear();
    while (pos_ < s_.size()) {
      const unsigned char uc = static_cast<unsigned char>(s_[pos_++]);
      if (uc == '"') return true;
      if (uc < 0x20) return false; // unescaped control char
      if (uc == '\\') {
        if (pos_ >= s_.size()) return false;
        const char e = s_[pos_++];
        switch (e) {
          case '"': out.push_back('"'); break;
          case '\\': out.push_back('\\'); break;
          case '/': out.push_back('/'); break;
          case 'b': out.push_back('\b'); break;
          case 'f': out.push_back('\f'); break;
          case 'n': out.push_back('\n'); break;
          case 'r': out.push_back('\r'); break;
          case 't': out.push_back('\t'); break;
          case 'u': {
            uint32_t code = 0;
            if (!readHex4(code)) return false;
            if (code == 0) return false; // reject embedded NUL injection
            if (code >= 0xD800 && code <= 0xDBFF) {
              // High surrogate MUST be followed by \uXXXX low surrogate
              if (pos_ + 2 > s_.size() || s_[pos_] != '\\' || s_[pos_ + 1] != 'u') return false;
              pos_ += 2;
              uint32_t low = 0;
              if (!readHex4(low) || low < 0xDC00 || low > 0xDFFF) return false;
              const uint32_t cp = 0x10000 + (((code - 0xD800) << 10) | (low - 0xDC00));
              appendUtf8(out, cp);
            } else if (code >= 0xDC00 && code <= 0xDFFF) {
              return false; // lone low surrogate
            } else {
              appendUtf8(out, code);
            }
            break;
          }
          default: return false;
        }
      } else {
        out.push_back(static_cast<char>(uc));
      }
    }
    return false;
  }

  bool parseNumber(Value& out) {
    const size_t start = pos_;
    if (s_[pos_] == '-') ++pos_;
    if (pos_ >= s_.size()) return false;
    if (s_[pos_] == '0') {
      ++pos_;
      if (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') return false;
    } else if (s_[pos_] >= '1' && s_[pos_] <= '9') {
      while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
    } else {
      return false;
    }
    if (pos_ < s_.size() && s_[pos_] == '.') {
      ++pos_;
      const size_t fracStart = pos_;
      while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
      if (pos_ == fracStart) return false; // trailing dot like "1."
    }
    if (pos_ < s_.size() && (s_[pos_] == 'e' || s_[pos_] == 'E')) {
      ++pos_;
      if (pos_ < s_.size() && (s_[pos_] == '+' || s_[pos_] == '-')) ++pos_;
      const size_t expStart = pos_;
      while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
      if (pos_ == expStart) return false; // bare exponent like "1e"
    }
    // Locale-independent parsing via classic C locale istringstream
    std::istringstream iss(std::string(s_.substr(start, pos_ - start)));
    iss.imbue(std::locale::classic());
    double v = 0.0;
    iss >> v;
    if (!iss || !iss.eof() || !std::isfinite(v)) return false;
    out.data = v;
    return true;
  }

  bool parseArray(Value& out, int depth) {
    ++pos_;
    Array arr;
    skipWs();
    if (pos_ < s_.size() && s_[pos_] == ']') {
      ++pos_;
      out.data = std::move(arr);
      return true;
    }
    while (pos_ < s_.size()) {
      Value item;
      if (!parseValue(item, depth)) return false;
      arr.push_back(std::move(item));
      skipWs();
      if (pos_ < s_.size() && s_[pos_] == ',') {
        ++pos_;
        continue;
      }
      if (pos_ < s_.size() && s_[pos_] == ']') {
        ++pos_;
        out.data = std::move(arr);
        return true;
      }
      return false;
    }
    return false;
  }

  bool parseObject(Value& out, int depth) {
    ++pos_;
    Object obj;
    skipWs();
    if (pos_ < s_.size() && s_[pos_] == '}') {
      ++pos_;
      out.data = std::move(obj);
      return true;
    }
    while (pos_ < s_.size()) {
      skipWs();
      std::string key;
      if (!parseString(key)) return false;
      skipWs();
      if (pos_ >= s_.size() || s_[pos_] != ':') return false;
      ++pos_;
      Value val;
      if (!parseValue(val, depth)) return false;
      obj[std::move(key)] = std::move(val);
      skipWs();
      if (pos_ < s_.size() && s_[pos_] == ',') {
        ++pos_;
        continue;
      }
      if (pos_ < s_.size() && s_[pos_] == '}') {
        ++pos_;
        out.data = std::move(obj);
        return true;
      }
      return false;
    }
    return false;
  }

  std::string_view s_;
  size_t pos_ = 0;
};

inline std::string escape(const std::string& in) {
  std::ostringstream os;
  os.imbue(std::locale::classic());
  os << '"';
  for (unsigned char c : in) {
    switch (c) {
      case '"': os << "\\\""; break;
      case '\\': os << "\\\\"; break;
      case '\b': os << "\\b"; break;
      case '\f': os << "\\f"; break;
      case '\n': os << "\\n"; break;
      case '\r': os << "\\r"; break;
      case '\t': os << "\\t"; break;
      default:
        if (c < 0x20) {
          os << "\\u" << std::hex << std::setw(4) << std::setfill('0') << static_cast<int>(c) << std::dec;
        } else {
          os << static_cast<char>(c);
        }
        break;
    }
  }
  os << '"';
  return os.str();
}

inline std::string formatDouble(double v) {
  if (!std::isfinite(v)) return "0";
  std::ostringstream os;
  os.imbue(std::locale::classic());
  os << std::fixed << std::setprecision(4) << v;
  std::string s = os.str();
  while (s.size() > 1 && s.back() == '0') s.pop_back();
  if (!s.empty() && s.back() == '.') s.pop_back();
  if (s == "-0") s = "0";
  return s;
}

} // namespace mousa::json
