import Hero from '@/components/Hero';
import About from '@/components/About';
import Resume from '@/components/Resume';
import Contact from '@/components/Contact';
import BlogSidebar from '@/components/BlogSidebar';
import { getAllPosts } from '@/lib/posts';

export default function Home() {
  const posts = getAllPosts();
  return (
    <>
      <BlogSidebar posts={posts} />
      <main>
        <Hero />
        <About />
        <Resume />
        <Contact />
      </main>
    </>
  );
}
