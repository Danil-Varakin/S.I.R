// [STRICT] MUST-REFUSE: } названа без своего if — по паре это } Flush(), а за ней нет `pending_ = 0;`
namespace io {

void Writer::Flush() {
  if (pending_ > 0) {
    WriteAll(buffer_, pending_);
  }
  pending_ = 0;
}

}  // namespace io
