void choose(int x) {}
void choose(double x) {}
void choose(int x, int y) {}
void test_int(void) { choose(1); }
void test_double(void) { choose(1.5); }
void test_pair(void) { choose(1, 2); }
namespace net { void init(void) {} }
namespace io { void init(void) {} }
void start(void) { net::init(); }
struct Port { int state; };
struct Task { int state; };
int inspect(Port *p) { return p->state; }

